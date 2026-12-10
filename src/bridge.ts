import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { appendHistory, attachmentFileMetadata, historyError } from '../bin/history.cjs'

import {
  DEFAULT_BASE_URL,
  DEFAULT_CDN_BASE_URL,
  MessageItemType,
  MessageType,
  STALE_TOKEN_ERRCODE,
  TypingStatus,
  downloadInboundMedia,
  extractMessageContent,
  fetchQRCode,
  getConfig,
  getUpdates,
  notifyStart,
  notifyStop,
  pollQRStatus,
  sendText,
  sendTyping,
  type DownloadedMedia,
  type FetchLike,
  type WeixinMessage
} from './ilink'
import type {
  ConfigUpdateInput,
  ConnectionState,
  HistoryAttachment,
  HistoryEntry,
  OrcaBotInfo,
  QrViewState,
  RoutingMode,
  WeixinSnapshot
} from './protocol'
import { bridgeClock, InboundBatches, type BridgeClock, type InboundTiming } from './inbound-batches'
import { encodeQrMatrix, renderQrPng, renderQrSvg, renderQrUnicode } from './qrcode'
import {
  formatAgentsListReply,
  maskUserId,
  parseAgentRouting,
  resolveBotName,
  resolveDefaultBotName,
  resolveEntryBotName
} from './routing'
import { StateStore, type AccountRecord, type PendingReqEntry, type PendingReqMeta } from './state'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const DEFAULT_ASSETS_DIR = path.join(PLUGIN_ROOT, 'assets')
const DEFAULT_CLI_PATH = path.join(PLUGIN_ROOT, 'bin', 'orca-weixin.mjs')

const DIRECT_SUBCHAT_TITLE = '微信 ClawBot'
const BRIDGE_TERMINAL_TITLE = 'WeChat Bridge'
const BRIDGE_TERMINAL_COMMAND =
  process.platform === 'win32'
    ? 'powershell.exe -NoLogo -NoProfile -Command "while (1) { Start-Sleep -Seconds 3600 }"'
    : 'while :; do sleep 3600; done'

export interface ResolveOrcaBinOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  execPath?: string
  existsSync?: (p: string) => boolean
}

export function resolveOrcaBin(opts: ResolveOrcaBinOptions = {}): string {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const execPath = opts.execPath ?? process.execPath
  const exists = opts.existsSync ?? fs.existsSync
  const pathMod = platform === 'win32' ? path.win32 : path.posix

  if (env.ORCA_CLI_COMMAND?.trim()) {
    return env.ORCA_CLI_COMMAND.trim()
  }

  const candidates =
    platform === 'win32'
      ? [
          execPath ? pathMod.join(pathMod.dirname(execPath), 'resources', 'bin', 'orca.exe') : '',
          env.LOCALAPPDATA
            ? pathMod.join(env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe')
            : '',
          env.ProgramFiles
            ? pathMod.join(env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe')
            : '',
          env.USERPROFILE ? pathMod.join(env.USERPROFILE, '.local', 'bin', 'orca.exe') : ''
        ]
      : [
          '/Applications/Orca.app/Contents/Resources/bin/orca',
          pathMod.join(env.HOME || '', '.local', 'bin', 'orca'),
          '/opt/homebrew/bin/orca',
          '/usr/local/bin/orca'
        ]

  for (const p of candidates) {
    if (p && exists(p)) return p
  }
  return platform === 'win32' ? 'orca.exe' : 'orca'
}

export function buildOrcaEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  orcaBin = '',
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const delimiter = platform === 'win32' ? ';' : ':'
  const binDir = orcaBin && pathMod.isAbsolute(orcaBin) ? pathMod.dirname(orcaBin) : ''

  const extraPaths =
    platform === 'win32'
      ? [
          binDir,
          baseEnv.LOCALAPPDATA
            ? pathMod.join(baseEnv.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin')
            : '',
          baseEnv.ProgramFiles ? pathMod.join(baseEnv.ProgramFiles, 'Orca', 'resources', 'bin') : '',
          baseEnv.USERPROFILE ? pathMod.join(baseEnv.USERPROFILE, '.local', 'bin') : ''
        ].filter(Boolean)
      : [
          binDir,
          '/Applications/Orca.app/Contents/Resources/bin',
          pathMod.join(baseEnv.HOME || '', '.local', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
          '/bin'
        ].filter(Boolean)

  const pathKey =
    platform === 'win32'
      ? Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path'
      : 'PATH'
  const existingPath = env[pathKey] || ''
  const merged = [...new Set(extraPaths)]
  env[pathKey] = existingPath
    ? `${merged.join(delimiter)}${delimiter}${existingPath}`
    : merged.join(delimiter)
  return env
}

export type RunOrcaFn = (args: string[], opts?: { timeoutMs?: number }) => string

export interface WeixinBridgeOptions {
  stateDir?: string
  assetsDir?: string
  cliPath?: string
  fallbackGraceMs?: number
  fetchFn?: FetchLike
  runOrca?: RunOrcaFn
  writeHistory?: typeof appendHistory
  clock?: BridgeClock
  inboundTiming?: InboundTiming
  onStateChange?: (snapshot: WeixinSnapshot) => void
  onNotify?: (title: string, body: string) => void
  onLog?: (message: string) => void
}

export interface StopBridgeOptions {
  drainTimeoutMs?: number
  pollIntervalMs?: number
}

export interface DrainBridgeResult {
  snapshot: WeixinSnapshot
  remainingPending: PendingReqEntry[]
  pendingReqsFile: string
}

interface QueuedInbound {
  account: AccountRecord
  fromUserId: string
  contextToken?: string
  targetBot: string
  entryBot: string
  routingMode: RoutingMode
  effectiveText: string
  explicit: boolean
  downloaded: Promise<DownloadedMedia[]>
  history: Omit<HistoryEntry, 'id'>
}

function defaultRunOrca(args: string[], opts: { timeoutMs?: number } = {}): string {
  const orcaBin = resolveOrcaBin()
  const env = buildOrcaEnv(process.env, orcaBin)
  try {
    return execFileSync(orcaBin, args, {
      encoding: 'utf-8',
      env,
      timeout: opts.timeoutMs ?? 15_000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    throw toOrcaCliError(err, args)
  }
}

function toText(v: unknown): string {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && 'toString' in v) return String(v)
  return ''
}

/**
 * `execFileSync` throws a bare `Command failed: <argv>` error and keeps the real
 * diagnosis in `stderr`, which the bridge used to drop on the floor. Wrap it so the
 * full CLI output (argv, exit status, stderr) survives and can be logged / reported.
 */
function toOrcaCliError(err: unknown, args: string[]): Error {
  const e = err as {
    status?: number | null
    signal?: string | null
    stdout?: unknown
    stderr?: unknown
    message?: string
    code?: string
  }
  const stderrText = toText(e?.stderr).trim()
  const stdoutText = toText(e?.stdout).trim()
  const detail = stderrText || stdoutText || e?.message || String(err)
  const reason = detail.split('\n').map((l) => l.trim()).find(Boolean) ?? detail
  const wrapped = new Error(`orca ${args.slice(0, 3).join(' ')} 失败: ${reason}`) as Error & {
    orcaArgv?: string[]
    orcaStderr?: string
    orcaStdout?: string
    orcaStatus?: number | null
    orcaSignal?: string | null
    orcaCode?: string
  }
  wrapped.orcaArgv = [resolveOrcaBin(), ...args]
  wrapped.orcaStderr = stderrText
  wrapped.orcaStdout = stdoutText
  wrapped.orcaStatus = e?.status ?? null
  wrapped.orcaSignal = e?.signal ?? null
  wrapped.orcaCode = e?.code
  return wrapped
}

/** Turn a failed `orca` CLI call into a sentence a WeChat user can act on. */
export function describeOrcaFailure(err: unknown, ctx: { bot?: string } = {}): string {
  const e = err as { orcaStderr?: string; message?: string }
  const text = `${e?.orcaStderr || ''}\n${e?.message || String(err)}`
  const bot = ctx.bot ? `“${ctx.bot}”` : '目标 Bot'
  if (/terminal_not_found|no live pane|durable Run\/Dispatch mailbox/i.test(text)) {
    return `Bot ${bot} 当前没有可用会话（Home Chat 还没打开）。先在 Orca 里点开它、让它的窗口跑起来，再发一次。`
  }
  if (/no_active_sender_terminal|could not determine the calling terminal/i.test(text)) {
    return '插件进程拿不到 Orca 终端身份（no_active_sender_terminal）：需要一个长期在线的 Orca 终端做发送方。请在 Orca 里开一个终端（标题含 wechat/bridge 可自动识别），并把它的 handle 填到 ~/.orca-weixin/config.json 的 terminalHandle。'
  }
  if (/no bot named|bot_not_found|unknown bot|bot not found/i.test(text)) {
    return `本机 Orca 里没有名为 ${bot} 的 Bot。请先在 Orca 里建一个，或把插件设置里的入口 Bot 改成已存在的名字。`
  }
  if (/ENOENT/i.test(text)) {
    return '找不到 orca 命令行（Orca 可能没装在这个路径，或版本过旧）。'
  }
  if (/ECONNREFUSED|ETIMEDOUT|socket hang up|EPIPE/i.test(text)) {
    return '连不上 Orca 主进程，确认 Orca 正在运行、没被挂起或重启中。'
  }
  const firstLine = text.split('\n').map((l) => l.trim()).find((l) => l && !/^Error: Command failed/.test(l))
  return (firstLine || '未知错误').slice(0, 200)
}

export interface OrcaTerminalInfo {
  handle: string
  title: string
  connected: boolean
}

export type SenderHandleSource = 'env' | 'config' | 'auto' | 'none'

export interface SenderHandleResolution {
  handle: string | null
  source: SenderHandleSource
  terminals: OrcaTerminalInfo[]
}

function emptyQrState(): QrViewState {
  return {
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
  }
}

function sleep(ms: number, signal?: AbortSignal, clock = bridgeClock): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const cancel = clock.after(ms, () => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    })
    const onAbort = () => {
      cancel()
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function inboxTimestamp(value: unknown): number | null {
  // Orca's inbox serializes SQLite UTC timestamps as ISO strings. Also accept
  // the original SQLite UTC form and numeric Unix milliseconds, never seconds.
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1e12 && value <= 8.64e15 ? value : null
  }
  if (typeof value !== 'string') return null
  const utc = /^(\d{4}-\d{2}-\d{2})(T| )(\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z)?$/.exec(value)
  if (!utc || (utc[2] === 'T' && !utc[5])) return null
  const datePart = `${utc[1]}T${utc[3]}`
  const timestamp = Date.parse(`${datePart}${utc[4] ?? ''}Z`)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 19) === datePart
    ? timestamp : null
}

export class WeixinBridgeService {
  readonly store: StateStore
  private readonly assetsDir: string
  private readonly cliPath: string
  private readonly fetchFn: FetchLike
  private readonly runOrca: RunOrcaFn
  private readonly writeHistory: typeof appendHistory
  private readonly clock: BridgeClock
  private readonly inboundBatches: InboundBatches<QueuedInbound>
  private inboundCheckpoint: Promise<void> = Promise.resolve()
  private readonly onStateChange?: (snapshot: WeixinSnapshot) => void
  private readonly onNotify?: (title: string, body: string) => void
  private readonly onLog?: (message: string) => void

  private bots: OrcaBotInfo[] = []
  private qr: QrViewState = emptyQrState()
  private qrAbort: AbortController | null = null
  private qrSeq = 0
  private pendingVerifyResolver: ((code: string) => void) | null = null
  private queuedVerifyCode: string | null = null

  private running = false
  private tokenExpired = false
  private lastError: string | null = null
  private updatesAbort: AbortController | null = null
  private forwarderAbort: AbortController | null = null
  private updatesTask: Promise<void> | null = null
  private forwarderTask: Promise<void> | null = null
  private stopPromise: Promise<WeixinSnapshot> | null = null
  private readonly fallbackGraceMs: number
  private pendingReqs = new Map<string, PendingReqMeta>()
  private fallbackSeenAt = new Map<string, { seenAt: number; fromLabel: string; ids: Set<string> }>()
  private fallbackNoticeOwners = new Map<string, string>()
  private terminals: OrcaTerminalInfo[] = []
  private terminalsAt = 0
  private terminalsLoaded = false
  private lastSenderCreateAt = 0
  private typingTimers = new Map<string, ReturnType<typeof setInterval>>()
  private historyWrites: Promise<void> = Promise.resolve()
  private queuedHistoryWrites = 0

  constructor(opts: WeixinBridgeOptions = {}) {
    this.store = new StateStore(opts.stateDir)
    this.assetsDir = opts.assetsDir ?? DEFAULT_ASSETS_DIR
    this.cliPath = opts.cliPath ?? DEFAULT_CLI_PATH
    this.fallbackGraceMs = opts.fallbackGraceMs ?? 4_000
    this.fetchFn = opts.fetchFn ?? fetch
    this.runOrca = opts.runOrca ?? defaultRunOrca
    this.writeHistory = opts.writeHistory ?? appendHistory
    this.clock = opts.clock ?? bridgeClock
    this.inboundBatches = new InboundBatches(this.clock,
      opts.inboundTiming ?? { textMs: 1_800, attachmentMs: 5_000, maxMs: 9_000 },
      (items) => this.dispatchInboundBatch(items),
      (err) => this.log(`Inbound batch failed: ${historyError(err)}`))
    this.onStateChange = opts.onStateChange
    this.onNotify = opts.onNotify
    this.onLog = opts.onLog
  }

  private log(msg: string): void {
    this.onLog?.(`[weixin] ${msg}`)
  }

  /** Append the full failure (argv + stdout + stderr) to <state>/errors.log; returns the path. */
  private writeErrorLog(kind: string, err: unknown, extra: Record<string, unknown> = {}): string {
    const e = err as {
      orcaArgv?: string[]
      orcaStderr?: string
      orcaStdout?: string
      orcaStatus?: number | null
      orcaCode?: string
      message?: string
      stack?: string
    }
    const file = this.store.filePath('errors.log')
    const block = [
      `=== ${new Date().toISOString()} [${kind}]`,
      JSON.stringify(extra),
      e?.orcaArgv ? `argv: ${e.orcaArgv.join(' ')}` : '',
      e?.orcaStatus != null ? `exit: ${e.orcaStatus}${e?.orcaCode ? ` (${e.orcaCode})` : ''}` : '',
      e?.orcaStderr ? `stderr: ${e.orcaStderr}` : '',
      e?.orcaStdout ? `stdout: ${e.orcaStdout.slice(0, 4000)}` : '',
      `message: ${e?.message || String(err)}`,
      e?.stack && !e?.orcaStderr ? e.stack : '',
      ''
    ]
      .filter(Boolean)
      .join('\n')
    try {
      this.store.ensureDirs()
      try {
        if (fs.statSync(file).size > 512 * 1024) {
          const tail = fs.readFileSync(file, 'utf-8').slice(-200 * 1024)
          fs.writeFileSync(file, tail, { encoding: 'utf-8', mode: 0o600 })
        }
      } catch {}
      fs.appendFileSync(file, `${block}\n`, { encoding: 'utf-8', mode: 0o600 })
    } catch (logErr) {
      this.log(`write error log failed: ${String(logErr)}`)
    }
    return file
  }

  private emit(): WeixinSnapshot {
    const snap = this.getSnapshot()
    this.onStateChange?.(snap)
    return snap
  }

  private computeConnectionState(account: AccountRecord | null): ConnectionState {
    if (this.qr.active) {
      if (this.qr.needsVerifyCode || this.qr.status === 'need_verifycode') return 'qr_verify_code'
      if (this.qr.status === 'scaned' || this.qr.status === 'scaned_but_redirect') {
        return 'qr_scanned'
      }
      return 'qr_waiting'
    }
    if (this.tokenExpired) return 'token_expired'
    if (this.running && account?.botToken) return 'connected'
    if (account?.botToken) return 'stopped'
    if (this.lastError) return 'error'
    return 'unbound'
  }

  refreshBots(): OrcaBotInfo[] {
    try {
      const raw = this.runOrca(['bot', 'list', '--json'], { timeoutMs: 8_000 })
      const parsed = JSON.parse(raw) as { result?: { bots?: OrcaBotInfo[] }; bots?: OrcaBotInfo[] }
      const list = parsed?.result?.bots ?? parsed?.bots ?? []
      if (Array.isArray(list)) {
        this.bots = list
          .filter((b) => b && typeof b.name === 'string')
          .map((b) => ({
            id: String(b.id ?? b.name),
            name: String(b.name),
            agent: typeof b.agent === 'string' && b.agent.trim() ? b.agent : 'bot'
          }))
      }
    } catch (err) {
      this.writeErrorLog('refreshBots', err)
      this.log(`refreshBots skipped: ${describeOrcaFailure(err)}`)
    }
    return this.bots
  }

  /** Live Orca terminals, cached briefly: orchestration needs one as the sender. */
  listTerminals(force = false): OrcaTerminalInfo[] {
    if (!force && this.terminalsLoaded && Date.now() - this.terminalsAt < 5_000) return this.terminals
    try {
      const raw = this.runOrca(['terminal', 'list', '--json'], { timeoutMs: 8_000 })
      const parsed = JSON.parse(raw) as {
        result?: { terminals?: Record<string, unknown>[] }
        terminals?: Record<string, unknown>[]
      }
      const list = parsed?.result?.terminals ?? parsed?.terminals ?? []
      if (Array.isArray(list)) {
        this.terminals = list
          .map((t) => ({
            handle: String(t.handle ?? ''),
            title: String(t.title ?? ''),
            connected: t.connected !== false && t.orphaned !== true
          }))
          .filter((t) => t.handle.startsWith('term_'))
        this.terminalsAt = Date.now()
        this.terminalsLoaded = true
      }
    } catch (err) {
      this.terminalsLoaded = false
      this.writeErrorLog('terminalList', err)
      this.log(`terminal list skipped: ${describeOrcaFailure(err)}`)
    }
    return this.terminals
  }

  /**
   * Orchestration refuses a command with no calling terminal (`no_active_sender_terminal`).
   * A plugin worker has no ORCA_TERMINAL_HANDLE, so resolve one explicitly: env → configured
   * handle (must be live & connected when terminal list succeeds) → a connected terminal titled
   * like a bridge (wechat/weixin/claw/bridge).
   */
  resolveSenderHandle(force = false): SenderHandleResolution {
    const envHandle = process.env.ORCA_TERMINAL_HANDLE?.trim()
    if (envHandle) return { handle: envHandle, source: 'env', terminals: [] }
    const configured = this.store.getConfig().terminalHandle?.trim()
    const terminals = this.listTerminals(force)
    if (configured) {
      if (!this.terminalsLoaded) {
        // `orca terminal list` failed transiently; trust the configured handle as best-effort.
        return { handle: configured, source: 'config', terminals }
      }
      const live = terminals.find((t) => t.handle === configured && t.connected)
      if (live) return { handle: configured, source: 'config', terminals }
    }
    const byTitle = terminals.find((t) => t.connected && /wechat|weixin|claw|bridge/i.test(t.title))
    if (byTitle) return { handle: byTitle.handle, source: 'auto', terminals }
    return { handle: null, source: 'none', terminals }
  }

  private requireSenderHandle(): string {
    const first = this.resolveSenderHandle()
    if (first.handle) return first.handle
    // Nothing live: recreate the dedicated bridge terminal this plugin owns.
    const created = this.ensureSenderTerminal(first.terminals)
    if (created) return created
    const terminals = first.terminals
    const known = terminals.length
      ? `\n当前在线终端：\n${terminals.map((t) => `- ${t.handle}  ${t.title || '(未命名)'}`).join('\n')}`
      : ''
    throw new Error(
      '插件进程拿不到 Orca 终端身份（no_active_sender_terminal）。' +
        '请把它的 handle 填到 ~/.orca-weixin/config.json 的 terminalHandle。' +
        known
    )
  }

  /**
   * Orchestration needs a live sender terminal. A plugin worker has none, so keep one
   * dedicated always-on terminal («WeChat Bridge») alive and remember its handle.
   * Rate-limited so a broken Orca does not spawn a tab per incoming WeChat message.
   */
  private ensureSenderTerminal(known?: OrcaTerminalInfo[]): string | null {
    const now = Date.now()
    if (now - this.lastSenderCreateAt < 60_000) return null
    this.lastSenderCreateAt = now
    try {
      const raw = this.runOrca(
        [
          'terminal',
          'create',
          '--title',
          BRIDGE_TERMINAL_TITLE,
          '--command',
          BRIDGE_TERMINAL_COMMAND,
          '--keep-open',
          '--json'
        ],
        { timeoutMs: 20_000 }
      )
      const parsed = JSON.parse(raw) as { result?: { terminal?: { handle?: string } } }
      const handle = String(parsed?.result?.terminal?.handle ?? '')
      if (handle.startsWith('term_')) {
        this.store.saveConfig({ terminalHandle: handle })
        this.terminals = []
        this.terminalsAt = 0
        this.terminalsLoaded = false
        this.log(`created bridge terminal ${handle} as the orchestration sender`)
        return handle
      }
    } catch (err) {
      this.writeErrorLog('createSenderTerminal', err, {
        knownTerminals: (known ?? []).map((t) => t.handle)
      })
      this.log(`create bridge terminal failed: ${describeOrcaFailure(err)}`)
    }
    return null
  }

  getSnapshot(): WeixinSnapshot {
    const account = this.store.getAccount()
    const cfg = this.store.getConfig()
    const entryBot = resolveEntryBotName(this.bots, cfg.entryBot)
    const defaultBot = resolveDefaultBotName(this.bots, cfg.defaultBot, cfg.entryBot)
    return {
      connectionState: this.computeConnectionState(account),
      bound: Boolean(account?.botToken),
      running: this.running,
      botId: account?.accountId ?? null,
      maskedOwnerUserId: maskUserId(account?.ownerUserId),
      baseUrl: account?.baseUrl || DEFAULT_BASE_URL,
      savedAt: account?.savedAt ?? null,
      lastError: this.lastError,
      stateDir: this.store.dir,
      qr: { ...this.qr },
      config: {
        routingMode: cfg.routingMode,
        entryBot,
        defaultBot,
        autoStart: cfg.autoStart
      },
      bots: [...this.bots],
      activity: this.store.getActivity(20)
    }
  }

  updateConfig(patch: ConfigUpdateInput): WeixinSnapshot {
    this.store.saveConfig(patch)
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: patch.defaultBot || patch.entryBot || 'Config',
      snippet: `路由配置已更新 (${patch.routingMode ?? this.store.getConfig().routingMode})`,
      status: 'ok'
    })
    return this.emit()
  }

  clearActivity(): WeixinSnapshot {
    this.store.clearActivity()
    return this.emit()
  }

  // -------------------------------------------------------------------------
  // QR Login Flow
  // -------------------------------------------------------------------------

  private cleanupLiveQrAssets(): void {
    try {
      if (!fs.existsSync(this.assetsDir)) return
      for (const name of fs.readdirSync(this.assetsDir)) {
        if (name.startsWith('qr-live-') && name.endsWith('.png')) {
          try {
            fs.unlinkSync(path.join(this.assetsDir, name))
          } catch {}
        }
      }
    } catch {}
  }

  private renderAndSaveQr(qrcodeUrl: string): {
    imagePath: string
    unicodeQr: string
    svgQr: string
  } {
    const matrix = encodeQrMatrix(qrcodeUrl)
    const pngBuf = renderQrPng(matrix, { moduleSize: 8, margin: 4 })
    const svgQr = renderQrSvg(matrix, { moduleSize: 6, margin: 4 })
    const unicodeQr = renderQrUnicode(matrix, { margin: 2 })

    this.store.ensureDirs()
    try {
      fs.writeFileSync(this.store.filePath('qrcode.png'), pngBuf, { mode: 0o600 })
    } catch {}

    let imagePath = ''
    try {
      fs.mkdirSync(this.assetsDir, { recursive: true })
      this.cleanupLiveQrAssets()
      this.qrSeq += 1
      const fileName = `qr-live-${Date.now()}-${this.qrSeq}.png`
      fs.writeFileSync(path.join(this.assetsDir, fileName), pngBuf)
      imagePath = `assets/${fileName}`
    } catch (err) {
      this.log(`Could not write live QR image to assets/: ${String(err)}`)
    }

    return { imagePath, unicodeQr, svgQr }
  }

  async generateQr(): Promise<WeixinSnapshot> {
    this.cancelQrInternal()
    this.lastError = null
    this.tokenExpired = false

    const existing = this.store.getAccount()
    const localTokens = existing?.botToken ? [existing.botToken] : []

    let qrResp
    try {
      qrResp = await fetchQRCode({ localTokens, fetchFn: this.fetchFn })
    } catch (err) {
      this.lastError = `获取二维码失败: ${String(err)}`
      return this.emit()
    }

    if (!qrResp?.qrcode || !qrResp?.qrcode_img_content) {
      this.lastError = `微信返回了无效的二维码响应`
      return this.emit()
    }

    const rendered = this.renderAndSaveQr(qrResp.qrcode_img_content)
    const abort = new AbortController()
    this.qrAbort = abort
    this.qr = {
      active: true,
      status: 'wait',
      message: '请使用手机微信扫描上方二维码',
      qrcodeUrl: qrResp.qrcode_img_content,
      imagePath: rendered.imagePath,
      unicodeQr: rendered.unicodeQr,
      svgQr: rendered.svgQr,
      startedAt: Date.now(),
      needsVerifyCode: false,
      verifyError: null
    }
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: 'iLink',
      snippet: '已生成微信 ClawBot 扫码二维码，等待扫描',
      status: 'pending'
    })

    const snap = this.emit()
    void this.pollQrLoop(qrResp.qrcode, abort.signal)
    return snap
  }

  submitVerifyCode(code: string): WeixinSnapshot {
    const clean = String(code ?? '').trim()
    if (!clean) {
      this.qr.verifyError = '请输入手机微信显示的配对验证码'
      return this.emit()
    }
    this.qr.verifyError = null
    this.qr.message = '正在提交配对验证码...'
    if (this.pendingVerifyResolver) {
      const resolve = this.pendingVerifyResolver
      this.pendingVerifyResolver = null
      resolve(clean)
    } else {
      this.queuedVerifyCode = clean
    }
    return this.emit()
  }

  private cancelQrInternal(): void {
    if (this.qrAbort) {
      this.qrAbort.abort()
      this.qrAbort = null
    }
    this.pendingVerifyResolver = null
    this.queuedVerifyCode = null
    this.qr = emptyQrState()
    this.cleanupLiveQrAssets()
  }

  cancelQr(): WeixinSnapshot {
    this.cancelQrInternal()
    return this.emit()
  }

  private waitForVerifyCode(signal: AbortSignal): Promise<string | null> {
    if (this.queuedVerifyCode) {
      const c = this.queuedVerifyCode
      this.queuedVerifyCode = null
      return Promise.resolve(c)
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        this.pendingVerifyResolver = null
        resolve(null)
      }
      if (signal.aborted) {
        resolve(null)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.pendingVerifyResolver = (code: string) => {
        signal.removeEventListener('abort', onAbort)
        resolve(code)
      }
    })
  }

  private async pollQrLoop(initialQrCode: string, signal: AbortSignal): Promise<void> {
    let activeQr = initialQrCode
    let currentBaseUrl = DEFAULT_BASE_URL
    let pendingVerifyCode: string | undefined = undefined
    let refreshCount = 0
    const deadline = Date.now() + 8 * 60_000

    while (!signal.aborted && Date.now() < deadline) {
      if (!pendingVerifyCode && this.queuedVerifyCode) {
        pendingVerifyCode = this.queuedVerifyCode
        this.queuedVerifyCode = null
      }

      const resp = await pollQRStatus({
        baseUrl: currentBaseUrl,
        qrcode: activeQr,
        verifyCode: pendingVerifyCode,
        abortSignal: signal,
        fetchFn: this.fetchFn
      })
      if (signal.aborted) return

      if (resp.status === 'wait') {
        await sleep(1000, signal)
        continue
      }

      if (resp.status === 'scaned') {
        pendingVerifyCode = undefined
        this.qr.status = 'scaned'
        this.qr.needsVerifyCode = false
        this.qr.verifyError = null
        this.qr.message = '已扫码，请在手机微信上点击确认连接'
        this.emit()
        await sleep(1000, signal)
        continue
      }

      if (resp.status === 'scaned_but_redirect' && resp.redirect_host) {
        currentBaseUrl = `https://${resp.redirect_host}`
        this.qr.status = 'scaned_but_redirect'
        this.qr.message = `已扫码，正在切换至最优登录节点...`
        this.emit()
        continue
      }

      if (resp.status === 'need_verifycode') {
        const wasRetry = Boolean(pendingVerifyCode)
        this.qr.status = 'need_verifycode'
        this.qr.needsVerifyCode = true
        this.qr.verifyError = wasRetry ? '配对验证码不匹配，请重新输入' : null
        this.qr.message = '请在下方输入手机微信上显示的配对数字'
        this.emit()

        const code = await this.waitForVerifyCode(signal)
        if (!code || signal.aborted) return
        pendingVerifyCode = code
        continue
      }

      if (resp.status === 'expired' || resp.status === 'verify_code_blocked') {
        refreshCount += 1
        if (refreshCount > 3) {
          this.qr.active = false
          this.qr.status = 'expired'
          this.qr.message = '二维码已过期，请点击“生成微信扫码二维码”重试'
          this.cleanupLiveQrAssets()
          this.emit()
          return
        }
        try {
          const existing = this.store.getAccount()
          const nextQr = await fetchQRCode({
            localTokens: existing?.botToken ? [existing.botToken] : [],
            fetchFn: this.fetchFn
          })
          activeQr = nextQr.qrcode
          currentBaseUrl = DEFAULT_BASE_URL
          pendingVerifyCode = undefined
          const rendered = this.renderAndSaveQr(nextQr.qrcode_img_content)
          this.qr = {
            ...this.qr,
            status: 'wait',
            message: `二维码已自动刷新 (${refreshCount}/3)，请扫描新二维码`,
            qrcodeUrl: nextQr.qrcode_img_content,
            imagePath: rendered.imagePath,
            unicodeQr: rendered.unicodeQr,
            svgQr: rendered.svgQr,
            startedAt: Date.now(),
            needsVerifyCode: false,
            verifyError: null
          }
          this.emit()
        } catch (err) {
          this.qr.active = false
          this.qr.status = 'error'
          this.lastError = `自动刷新二维码失败: ${String(err)}`
          this.emit()
          return
        }
        continue
      }

      if (resp.status === 'binded_redirect') {
        const existing = this.store.getAccount()
        this.cancelQrInternal()
        if (existing?.botToken) {
          this.store.appendActivity({
            timestamp: Date.now(),
            direction: 'system',
            botName: 'iLink',
            snippet: '复用已绑定的微信 ClawBot 凭据，启动监听',
            status: 'ok'
          })
          await this.start()
          return
        }
        this.lastError = '微信提示已绑定，但本地缺少 account.json 凭据，请重新扫码'
        this.emit()
        return
      }

      if (resp.status === 'confirmed' && resp.bot_token) {
        const saved: AccountRecord = {
          accountId: resp.ilink_bot_id || 'clawbot',
          botToken: resp.bot_token,
          baseUrl: resp.baseurl || DEFAULT_BASE_URL,
          cdnBaseUrl: DEFAULT_CDN_BASE_URL,
          ownerUserId: resp.ilink_user_id || '',
          savedAt: new Date().toISOString()
        }
        this.store.saveAccount(saved)
        this.cancelQrInternal()
        this.tokenExpired = false
        this.lastError = null
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'system',
          botName: 'iLink',
          snippet: `微信扫码绑定成功 (botId=${saved.accountId})`,
          status: 'ok'
        })
        this.onNotify?.('WeChat ClawBot 已连接', `绑定成功，Bot ID: ${saved.accountId}`)
        await this.start()
        return
      }

      await sleep(1000, signal)
    }

    if (!signal.aborted) {
      this.cancelQrInternal()
      this.lastError = '等待扫码超时，请重新生成二维码'
      this.emit()
    }
  }

  // -------------------------------------------------------------------------
  // Listener Daemon Lifecycle
  // -------------------------------------------------------------------------

  /** Inspect currently tracked pending replies (persisted across stop/upgrade). */
  getPendingRequests(): PendingReqEntry[] {
    const delivered = this.store.getDeliveredReqs()
    const merged = new Map<string, PendingReqMeta>()
    for (const [reqId, meta] of Object.entries(this.store.getPendingReqs())) {
      if (!delivered[reqId]) merged.set(reqId, meta)
    }
    for (const [reqId, meta] of this.pendingReqs.entries()) {
      if (!delivered[reqId]) merged.set(reqId, meta)
    }
    return [...merged.entries()]
      .map(([requestId, meta]) => ({ requestId, ...meta }))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  private trackPendingReq(reqId: string, meta: PendingReqMeta): void {
    this.pendingReqs.set(reqId, meta)
    this.store.setPendingReq(reqId, meta)
  }

  private untrackPendingReq(reqId: string): void {
    this.pendingReqs.delete(reqId)
    this.store.removePendingReq(reqId)
  }

  async start(): Promise<WeixinSnapshot> {
    if (this.stopPromise) await this.stopPromise
    const account = this.store.getAccount()
    if (!account?.botToken) {
      this.lastError = '尚未绑定微信 ClawBot，请先生成二维码扫码登录'
      return this.emit()
    }
    if (this.running) return this.getSnapshot()

    this.lastError = null
    this.tokenExpired = false
    this.refreshBots()

    // Reload any pending replies persisted before a stop or same-binding upgrade.
    this.pendingReqs.clear()
    for (const [reqId, meta] of Object.entries(this.store.getPendingReqs())) {
      this.pendingReqs.set(reqId, meta)
    }

    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    await notifyStart({ baseUrl, token: account.botToken, fetchFn: this.fetchFn }).catch((err) => {
      this.log(`notifyStart warning: ${String(err)}`)
    })

    const updatesAbort = new AbortController()
    const forwarderAbort = new AbortController()
    this.updatesAbort = updatesAbort
    this.forwarderAbort = forwarderAbort
    this.running = true

    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: 'Listener',
      snippet: `已启动微信消息监听 (${this.store.getConfig().routingMode === 'unified' ? '统一入口模式' : '直达子会话模式'})`,
      status: 'ok'
    })

    const snap = this.emit()
    this.updatesTask = this.runUpdatesLoop(account, updatesAbort.signal)
    this.forwarderTask = this.runOrcaReplyForwarder(account, forwarderAbort.signal)
    return snap
  }

  async stop(opts: StopBridgeOptions = {}): Promise<WeixinSnapshot> {
    if (this.stopPromise) return this.stopPromise

    const runStop = async (): Promise<WeixinSnapshot> => {
      const wasRunning = this.running
      const account = this.store.getAccount()
      this.running = false

      // 1. Stop polling new WeChat updates and wait for any in-flight batch + sync-buf save to finish.
      if (this.updatesAbort) {
        this.updatesAbort.abort()
        this.updatesAbort = null
      }
      if (this.updatesTask) {
        await this.updatesTask.catch(() => {})
        this.updatesTask = null
      }
      await this.inboundBatches.flush()
      await this.inboundCheckpoint

      // 2. Stop the background reply forwarder loop and wait for any in-flight forward to exit.
      if (this.forwarderAbort) {
        this.forwarderAbort.abort()
        this.forwarderAbort = null
      }
      if (this.forwarderTask) {
        await this.forwarderTask.catch(() => {})
        this.forwarderTask = null
      }

      // 3. Flush ready replies already in orchestration inbox before shutting down.
      //    Unfinished requests stay persisted in pending-reqs.json so a same-binding restart/upgrade
      //    can seamlessly pick them up.
      if (wasRunning && account?.botToken && this.pendingReqs.size > 0) {
        await this.pollOrcaInboxOnce(account)
        const drainTimeoutMs = Math.max(0, opts.drainTimeoutMs ?? 0)
        if (drainTimeoutMs > 0 && this.pendingReqs.size > 0) {
          const pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? 500)
          const deadline = Date.now() + drainTimeoutMs
          while (this.pendingReqs.size > 0 && Date.now() < deadline) {
            const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()))
            if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
            await this.pollOrcaInboxOnce(account)
          }
        }
      }

      for (const timer of this.typingTimers.values()) {
        clearInterval(timer)
      }
      this.typingTimers.clear()

      if (wasRunning && account?.botToken) {
        await notifyStop({
          baseUrl: account.baseUrl || DEFAULT_BASE_URL,
          token: account.botToken,
          fetchFn: this.fetchFn
        }).catch(() => {})
        const remaining = this.getPendingRequests().length
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'system',
          botName: 'Listener',
          snippet:
            remaining > 0
              ? `已停止微信消息监听（保留 ${remaining} 条待回传请求，重启后继续转发）`
              : '已停止微信消息监听',
          status: 'ok'
        })
      }
      if (this.queuedHistoryWrites > 0) {
        const timeout = new AbortController()
        await Promise.race([this.historyWrites, sleep(500, timeout.signal)])
        timeout.abort()
      }
      return this.emit()
    }

    this.stopPromise = runStop().finally(() => {
      this.stopPromise = null
    })
    return this.stopPromise
  }

  /**
   * Gracefully stop accepting new WeChat updates, drain pending replies up to `timeoutMs`,
   * wait for both loops to exit, and return any still-pending requests preserved on disk.
   */
  async drain(opts: { timeoutMs?: number; pollIntervalMs?: number } = {}): Promise<DrainBridgeResult> {
    const snapshot = await this.stop({
      drainTimeoutMs: opts.timeoutMs ?? 15_000,
      pollIntervalMs: opts.pollIntervalMs
    })
    return {
      snapshot,
      remainingPending: this.getPendingRequests(),
      pendingReqsFile: this.store.filePath('pending-reqs.json')
    }
  }

  async restart(): Promise<WeixinSnapshot> {
    await this.stop()
    return this.start()
  }

  async logout(): Promise<WeixinSnapshot> {
    this.cancelQrInternal()
    await this.stop()
    this.pendingReqs.clear()
    this.fallbackSeenAt.clear()
    this.fallbackNoticeOwners.clear()
    this.store.clearAccount()
    this.tokenExpired = false
    this.lastError = null
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: 'Account',
      snippet: '已退出微信绑定并清除本地凭据',
      status: 'ok'
    })
    return this.emit()
  }

  async dispose(): Promise<void> {
    this.cancelQrInternal()
    await this.stop()
  }

  // -------------------------------------------------------------------------
  // Typing Indicator
  // -------------------------------------------------------------------------

  private startTypingKeeper(baseUrl: string, token: string, userId: string, typingTicket: string): void {
    this.clearTypingTimer(userId)
    const startedAt = Date.now()
    void sendTyping({
      baseUrl,
      token,
      ilinkUserId: userId,
      typingTicket,
      status: TypingStatus.TYPING,
      fetchFn: this.fetchFn
    }).catch(() => {})

    const timer = setInterval(() => {
      if (!this.running || Date.now() - startedAt > 90_000) {
        this.clearTypingTimer(userId)
        return
      }
      void sendTyping({
        baseUrl,
        token,
        ilinkUserId: userId,
        typingTicket,
        status: TypingStatus.TYPING,
        fetchFn: this.fetchFn
      }).catch(() => {})
    }, 8_000)
    timer.unref?.()
    this.typingTimers.set(userId, timer)
  }

  private clearTypingTimer(userId: string): void {
    const existing = this.typingTimers.get(userId)
    if (existing) {
      clearInterval(existing)
      this.typingTimers.delete(userId)
    }
  }

  private async stopTypingNow(baseUrl: string, token: string, userId: string): Promise<void> {
    this.clearTypingTimer(userId)
    const tickets = this.store.getTypingTickets()
    if (tickets[userId]) {
      await sendTyping({
        baseUrl,
        token,
        ilinkUserId: userId,
        typingTicket: tickets[userId],
        status: TypingStatus.CANCEL,
        fetchFn: this.fetchFn
      }).catch(() => {})
    }
  }

  // -------------------------------------------------------------------------
  // Dispatch to Orca
  // -------------------------------------------------------------------------

  private renameDirectSubchatQuietly(sessionId: string): void {
    const cleanId = sessionId.replace(/^orca_session_id:/, '').trim()
    if (!cleanId) return
    try {
      this.runOrca(['chat', 'rename', '--session', cleanId, '--name', DIRECT_SUBCHAT_TITLE, '--json'], {
        timeoutMs: 5_000
      })
    } catch {
      // Best-effort: older Orca builds without `chat rename` continue normally.
    }
  }

  private normalizePrefixedDirectSubchats(targetBot: string): void {
    try {
      const raw = this.runOrca(['bot', 'chats', '--bot', targetBot, '--json'], { timeoutMs: 6_000 })
      const parsed = JSON.parse(raw) as {
        result?: { chats?: Record<string, unknown>[] }
        chats?: Record<string, unknown>[]
      }
      const chats = parsed?.result?.chats ?? parsed?.chats
      if (!Array.isArray(chats)) return
      for (const c of chats) {
        if (!c || typeof c.id !== 'string' || c.closed === true || c.home === true) continue
        const title = String(c.title ?? '').trim()
        if (title.endsWith(`: ${DIRECT_SUBCHAT_TITLE}`) || title.endsWith(`：${DIRECT_SUBCHAT_TITLE}`)) {
          this.renameDirectSubchatQuietly(c.id)
        }
      }
    } catch {
      // Best-effort only.
    }
  }

  /**
   * Resolve the `--chat` argument for `direct` mode on a target bot.
   * Orca 1.4.300+ accepts `<chat_id>` or `new` (titled from `--subject`) rather than a title string.
   * Reuse an existing open subchat titled `微信 ClawBot` when present; otherwise pass `new` with
   * `--subject "微信 ClawBot"` so Orca creates one automatically. Falls back to the literal title
   * if `orca bot chats` is unavailable on older Orca builds.
   */
  private resolveDirectChatTarget(targetBot: string): { chatArg: string; isNew: boolean } {
    try {
      const raw = this.runOrca(['bot', 'chats', '--bot', targetBot, '--json'], { timeoutMs: 8_000 })
      const parsed = JSON.parse(raw) as {
        result?: { chats?: Record<string, unknown>[] }
        chats?: Record<string, unknown>[]
      }
      const chats = parsed?.result?.chats ?? parsed?.chats
      if (Array.isArray(chats)) {
        const matching = chats
          .filter((c) => {
            if (!c || typeof c.id !== 'string' || c.id.trim() === '') return false
            if (c.closed === true || c.home === true) return false
            const title = String(c.title ?? '').trim()
            return (
              title === DIRECT_SUBCHAT_TITLE ||
              title.endsWith(`: ${DIRECT_SUBCHAT_TITLE}`) ||
              title.endsWith(`：${DIRECT_SUBCHAT_TITLE}`)
            )
          })
          .sort((a, b) => Number(b.lastActivityAt ?? 0) - Number(a.lastActivityAt ?? 0))
        if (matching.length > 0) {
          const chosen = matching[0]
          const chosenId = String(chosen.id)
          if (String(chosen.title ?? '').trim() !== DIRECT_SUBCHAT_TITLE) {
            this.renameDirectSubchatQuietly(chosenId)
          }
          return { chatArg: chosenId, isNew: false }
        }
        return { chatArg: 'new', isNew: true }
      }
    } catch (err) {
      this.writeErrorLog('botChats', err, { targetBot })
      this.log(`bot chats lookup skipped for ${targetBot}: ${describeOrcaFailure(err, { bot: targetBot })}`)
    }
    return { chatArg: DIRECT_SUBCHAT_TITLE, isNew: false }
  }

  private dispatchToOrca(opts: {
    targetBot: string
    entryBot: string
    bodyFilePath: string
    subject: string
    routingMode: 'unified' | 'direct'
  }): { isDirectEntry: boolean; requestId: string | null } {
    const { targetBot, entryBot, bodyFilePath, subject, routingMode } = opts
    const fromArgs = process.env.ORCA_TERMINAL_HANDLE?.trim()
      ? []
      : ['--from', this.requireSenderHandle()]

    let args: string[]
    let isDirectEntry: boolean
    let createdNewDirectChat = false

    if (routingMode === 'direct') {
      isDirectEntry = true
      const { chatArg, isNew } = this.resolveDirectChatTarget(targetBot)
      createdNewDirectChat = isNew
      args = [
        'orchestration',
        'send',
        ...fromArgs,
        '--to',
        `bot:${targetBot}`,
        '--chat',
        chatArg,
        '--type',
        'question',
        '--subject',
        isNew ? DIRECT_SUBCHAT_TITLE : subject,
        '--body-file',
        bodyFilePath,
        '--json'
      ]
    } else {
      isDirectEntry = targetBot.toLowerCase() === entryBot.toLowerCase()
      const msgType = isDirectEntry ? 'question' : 'handoff'
      args = [
        'orchestration',
        'send',
        ...fromArgs,
        '--to',
        `bot:${entryBot}`,
        '--type',
        msgType,
        '--subject',
        subject,
        '--body-file',
        bodyFilePath,
        '--json'
      ]
    }

    const rawSend = this.runOrca(args)
    let requestId: string | null = null
    let targetSession: string | null = null
    try {
      const sendJson = JSON.parse(rawSend) as {
        result?: { messageId?: string; id?: string; to?: string; toHandle?: string }
        messageId?: string
      }
      requestId = sendJson?.result?.messageId || sendJson?.result?.id || sendJson?.messageId || null
      targetSession = sendJson?.result?.to || sendJson?.result?.toHandle || null
    } catch {
      const idMatch = rawSend.match(/messageId=(msg_[A-Za-z0-9_]+)/)
      requestId = idMatch?.[1] || null
    }
    if (createdNewDirectChat) {
      if (targetSession && targetSession.startsWith('orca_session_id:')) {
        this.renameDirectSubchatQuietly(targetSession)
      } else {
        this.normalizePrefixedDirectSubchats(targetBot)
      }
    }
    return { isDirectEntry, requestId }
  }

  // -------------------------------------------------------------------------
  // iLink Long-Poll Loop
  // -------------------------------------------------------------------------

  private queueHistory(entry: Omit<HistoryEntry, 'id'>): void {
    // Keep the bridge responsive even if a disk stalls. Bound the queue for this case.
    if (this.queuedHistoryWrites >= 256) return
    this.queuedHistoryWrites += 1
    if (this.queuedHistoryWrites === 256) this.log('WeChat history write queue is full')
    this.historyWrites = this.historyWrites.then(async () => {
      if (!(await this.writeHistory(this.store.dir, entry))) this.log('WeChat history append failed')
    }).catch(() => {
      this.log('WeChat history append failed')
    }).finally(() => {
      this.queuedHistoryWrites -= 1
    })
  }

  private async sendLoggedText(
    opts: Parameters<typeof sendText>[0],
    botName: string,
    requestId?: string,
    reply?: { agent?: string; receivedAt: number }
  ): Promise<void> {
    const entry: Omit<HistoryEntry, 'id'> = {
      timestamp: this.clock.wallTime(), direction: 'outbound', botName, text: opts.text, attachments: [],
      status: 'ok', requestId, agent: reply?.agent
    }
    try {
      await sendText(opts)
      entry.timestamp = this.clock.wallTime()
      if (reply && entry.timestamp >= reply.receivedAt) entry.latencyMs = entry.timestamp - reply.receivedAt
    } catch (err) {
      entry.status = 'error'
      entry.error = historyError(err)
      throw err
    } finally {
      this.queueHistory(entry)
    }
  }

  private async runUpdatesLoop(account: AccountRecord, signal: AbortSignal): Promise<void> {
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const token = account.botToken
    let getUpdatesBuf = this.store.getSyncBuf()
    let nextTimeoutMs = 35_000
    let consecutiveFailures = 0
    const seenMsgIds = new Set<string>()

    while (!signal.aborted && this.running) {
      try {
        const pollStartedAt = Date.now()
        const resp = await getUpdates({
          baseUrl,
          token,
          getUpdatesBuf,
          timeoutMs: nextTimeoutMs,
          abortSignal: signal,
          fetchFn: this.fetchFn
        })
        if (signal.aborted) break

        if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
          nextTimeoutMs = resp.longpolling_timeout_ms
        }

        const isErr =
          (resp.ret !== undefined && resp.ret !== 0) ||
          (resp.errcode !== undefined && resp.errcode !== 0)
        if (isErr) {
          if (resp.errcode === STALE_TOKEN_ERRCODE || resp.ret === STALE_TOKEN_ERRCODE) {
            this.running = false
            this.tokenExpired = true
            this.lastError = '微信登录会话已过期 (-14)，请重新扫码绑定'
            this.store.appendActivity({
              timestamp: Date.now(),
              direction: 'system',
              botName: 'iLink',
              snippet: '会话已过期 (-14)，监听已停止，请重新扫码',
              status: 'error'
            })
            this.onNotify?.('WeChat ClawBot 登录已过期', '微信返回 -14，请在面板中重新扫码连接。')
            this.emit()
            return
          }
          consecutiveFailures += 1
          this.log(
            `getUpdates error (${consecutiveFailures}): ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg || ''}`
          )
          await sleep(consecutiveFailures >= 3 ? 30_000 : 2_000, signal)
          if (consecutiveFailures >= 3) consecutiveFailures = 0
          continue
        }

        consecutiveFailures = 0
        const nextUpdatesBuf =
          resp.get_updates_buf != null && resp.get_updates_buf !== '' ? resp.get_updates_buf : null

        const completions = new Set<Promise<void>>()
        for (const msg of resp.msgs ?? []) {
          if (msg.message_type === MessageType.BOT) continue
          const msgId =
            msg.message_id ||
            msg.item_list?.find((i) => i.msg_id)?.msg_id ||
            `${msg.seq}-${msg.create_time_ms}`
          if (msgId && seenMsgIds.has(msgId)) continue
          if (msgId) {
            seenMsgIds.add(msgId)
            if (seenMsgIds.size > 500) {
              const first = seenMsgIds.values().next().value
              if (first) seenMsgIds.delete(first)
            }
          }

          const fromUserId = (msg.from_user_id || '').trim()
          if (!fromUserId) continue

          // Strict security: lock allowFrom exclusively to the bound ownerUserId
          if (account.ownerUserId && fromUserId !== account.ownerUserId) {
            this.log(`Ignoring message from unauthorized sender: ${maskUserId(fromUserId)}`)
            continue
          }
          if (!account.ownerUserId) {
            account.ownerUserId = fromUserId
            this.store.saveAccount(account)
            this.emit()
          }

          if (msg.context_token) {
            this.store.setContextToken(fromUserId, msg.context_token)
          }

          const queued = await this.handleInboundMessage(account, msg, fromUserId)
          if (queued) completions.add(queued.done)
        }
        if (nextUpdatesBuf !== null) {
          getUpdatesBuf = nextUpdatesBuf
          // Keep polling from the latest cursor in memory, but checkpoint only after
          // every message in this batch and preceding batches has been dispatched.
          this.inboundCheckpoint = this.inboundCheckpoint.then(async () => {
            await Promise.all(completions)
            this.store.saveSyncBuf(nextUpdatesBuf)
          }).catch((err) => this.log('Saving WeChat cursor failed: ' + historyError(err)))
        }
        if (signal.aborted) break
        if ((resp.msgs?.length ?? 0) === 0 && Date.now() - pollStartedAt < 100) {
          await sleep(100, signal)
        }
      } catch (err) {
        if (signal.aborted) break
        consecutiveFailures += 1
        this.log(`getUpdates loop exception (${consecutiveFailures}): ${String(err)}`)
        await sleep(consecutiveFailures >= 3 ? 30_000 : 2_000, signal)
        if (consecutiveFailures >= 3) consecutiveFailures = 0
      }
    }
  }

  private async downloadInboundAttachments(
    mediaItems: ReturnType<typeof extractMessageContent>['mediaItems'],
    cdnBaseUrl: string,
    history: Omit<HistoryEntry, 'id'>
  ): Promise<DownloadedMedia[]> {
    const downloaded: DownloadedMedia[] = []
    for (const mItem of mediaItems) {
      const kind = mItem.type === MessageItemType.IMAGE ? 'image' :
        mItem.type === MessageItemType.VIDEO ? 'video' : 'file'
      const fileName = mItem.file_item?.file_name || mItem.image_item?.file_name || mItem.video_item?.file_name
      // The advertised image and video sizes can describe the encrypted transfer.
      const size = Number(mItem.file_item?.len)
      const attachment: HistoryAttachment = {
        kind, fileName, size: Number.isSafeInteger(size) && size >= 0 ? size : undefined
      }
      history.attachments.push(attachment)
      try {
        const dl = await downloadInboundMedia(
          mItem,
          this.store.inboundDir,
          cdnBaseUrl,
          (url, init) => this.fetchFn(url, { ...init, signal: AbortSignal.timeout(30_000) })
        )
        if (dl) {
          downloaded.push(dl)
          attachment.path = path.resolve(dl.path)
          attachment.fileName ||= dl.fileName || path.basename(dl.path)
          Object.assign(attachment, await attachmentFileMetadata(attachment.path))
        } else {
          attachment.error = '微信未提供可下载的附件'
        }
      } catch (err) {
        attachment.error = historyError(err)
        this.log(`Media download failed: ${String(err)}`)
      }
      if (attachment.error) {
        history.status = 'error'
        history.error = '部分或全部附件下载失败'
      }
    }

    return downloaded
  }

  private async handleInboundMessage(
    account: AccountRecord,
    msg: WeixinMessage,
    fromUserId: string
  ): Promise<{ done: Promise<void> } | undefined> {
    const { text, rawText, quoteSummary, mediaItems } = extractMessageContent(msg)
    if (!rawText && !quoteSummary && !mediaItems.length) return
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const token = account.botToken
    const receivedAt = this.clock.wallTime()
    const history: Omit<HistoryEntry, 'id'> = {
      timestamp: msg.create_time_ms || receivedAt, receivedAt, direction: 'inbound', botName: 'WeChat',
      text: rawText, quote: quoteSummary || undefined, attachments: [], status: 'ok'
    }
    this.refreshBots()
    const cfg = this.store.getConfig()
    const entryBot = resolveEntryBotName(this.bots, cfg.entryBot)
    const defaultBot = resolveDefaultBotName(this.bots, cfg.defaultBot, cfg.entryBot)
    const routeInfo = parseAgentRouting(text, this.bots, defaultBot)
    const downloaded = this.downloadInboundAttachments(mediaItems, account.cdnBaseUrl || DEFAULT_CDN_BASE_URL, history)
    let queued = false
    try {
      if (routeInfo.kind === 'list_agents') {
        history.botName = 'Command'
        const reply = formatAgentsListReply({
          routingMode: cfg.routingMode,
          entryBot,
          defaultBot,
          bots: this.bots
        })
        await this.sendLoggedText({
          baseUrl,
          token,
          to: fromUserId,
          text: reply,
          contextToken: msg.context_token,
          fetchFn: this.fetchFn
        }, history.botName)
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'outbound',
          botName: 'Command',
          snippet: '/agents -> 已返回可用 Bot 列表',
          status: 'ok'
        })
        this.emit()
        return
      }

      if (routeInfo.kind === 'switch_agent') {
        history.botName = 'Command'
        const resolved = resolveBotName(routeInfo.rawTarget, this.bots)
        if (!resolved) {
          history.status = 'error'
          history.error = '未找到指定的 Bot'
          const available = this.bots.map((b) => b.name).join('、') || entryBot
          await this.sendLoggedText({
            baseUrl,
            token,
            to: fromUserId,
            text: `⚠️ 未找到名为 "${routeInfo.rawTarget}" 的 Bot。\n当前可用：${available}`,
            contextToken: msg.context_token,
            fetchFn: this.fetchFn
          }, history.botName)
          return
        }
        history.botName = resolved
        this.store.saveConfig({ defaultBot: resolved })
        await this.sendLoggedText({
          baseUrl,
          token,
          to: fromUserId,
          text:
            cfg.routingMode === 'unified'
              ? `✅ 已将默认回答切换为：${resolved}\n所有消息仍统一汇总在 Orca 的 ${entryBot} 主窗口展示。`
              : `✅ 已将默认回答切换为：${resolved}（直达子会话模式）。`,
          contextToken: msg.context_token,
          fetchFn: this.fetchFn
        }, history.botName)
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'system',
          botName: resolved,
          snippet: `通过微信 /use 切换默认回答 Bot -> ${resolved}`,
          status: 'ok'
        })
        this.emit()
        return
      }

      const targetBot = routeInfo.botName || entryBot
      history.botName = targetBot
      history.agent = this.historyAgent(targetBot)
      if (this.bots.length === 0) {
        history.status = 'error'
        const reason = '本机 Orca 里还没有可用的 Bot，插件没有可投递的目标。先在 Orca 里创建/打开一个 Bot，再把插件设置里的入口 Bot 填成它的名字。'
        history.error = historyError(reason)
        await this.sendLoggedText({
          baseUrl,
          token,
          to: fromUserId,
          text: `⚠️ ${reason}`,
          contextToken: msg.context_token,
          fetchFn: this.fetchFn
        }, history.botName)
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'inbound',
          botName: entryBot,
          snippet: reason.slice(0, 160),
          status: 'error'
        })
        this.emit()
        return
      }
      const effectiveText = routeInfo.cleanText
      if (!effectiveText && mediaItems.length === 0) {
        history.status = 'error'
        history.error = '未提供要发送给 Bot 的正文或附件'
        await this.sendLoggedText({
          baseUrl,
          token,
          to: fromUserId,
          text: `请在 @${targetBot} 后面附上要发送的内容，或发 \`/use ${targetBot}\` 切换默认 Bot。`,
          contextToken: msg.context_token,
          fetchFn: this.fetchFn
        }, history.botName)
        return
      }


      const targetId = this.bots.find((bot) => bot.name === targetBot)?.id
      const key = JSON.stringify([fromUserId, cfg.routingMode, entryBot, defaultBot, targetBot, targetId])
      const done = this.inboundBatches.add(key, {
        account, fromUserId, contextToken: msg.context_token, targetBot, entryBot,
        routingMode: cfg.routingMode, effectiveText, explicit: routeInfo.explicit, downloaded, history
      }, mediaItems.length > 0)
      queued = true
      return { done }
    } catch (err) {
      history.status = 'error'
      history.error = historyError(err)
      throw err
    } finally {
      if (!queued) {
        await downloaded
        this.queueHistory(history)
      }
    }
  }

  private async dispatchInboundBatch(items: QueuedInbound[]): Promise<void> {
    const first = items[0]
    const { account, fromUserId, targetBot, entryBot, routingMode } = first
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const token = account.botToken
    const contextToken = [...items].reverse().find((item) => item.contextToken)?.contextToken
    const effectiveText = items.map((item) => item.effectiveText).filter(Boolean).join('\n\n')
    const quoteSummary = items.map((item) => item.history.quote).filter(Boolean).join('\n')
    try {
      const downloaded = (await Promise.all(items.map((item) => item.downloaded))).flat()
      if (!effectiveText && !downloaded.length) return
      const tickets = this.store.getTypingTickets()
      if (!tickets[fromUserId]) {
        const cfgResp = await getConfig({
          baseUrl,
          token,
          ilinkUserId: fromUserId,
          contextToken,
          fetchFn: this.fetchFn
        }).catch(() => null)
        if (cfgResp?.typing_ticket) {
          this.store.setTypingTicket(fromUserId, cfgResp.typing_ticket)
          tickets[fromUserId] = cfgResp.typing_ticket
        }
      }
      if (tickets[fromUserId]) {
        this.startTypingKeeper(baseUrl, token, fromUserId, tickets[fromUserId])
      }

      const isDirectMode = routingMode === 'direct'
      const isDirectEntry = isDirectMode || targetBot.toLowerCase() === entryBot.toLowerCase()
      const timeStr = new Date(first.history.timestamp).toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai'
      })

      let lines: string[]
      if (isDirectEntry) {
        lines = [
          `📱 **微信消息**（${timeStr}）`,
          ...(quoteSummary ? [`> 引用：${quoteSummary}`] : []),
          ...(downloaded.length > 0
            ? [
                '附件：\n' +
                  downloaded
                    .map((d) => `- [${d.kind}] ${d.path}${d.fileName ? ` (${d.fileName})` : ''}`)
                    .join('\n')
              ]
            : []),
          '',
          effectiveText || '（请查看上方附件路径）',
          '',
          '---',
          `_说明：请务必使用 \`orca orchestration reply --id <本消息id> --body <回答>\`（多行内容可先写临时文件再用 \`--body-file\`）回传给发起方，桥接进程会自动推送到主人微信；如需发送图片/文件附件，请执行 \`node "${this.cliPath}" send --to "${fromUserId}" --bot "${targetBot}" --history-req <本消息id> --text-file <文件> --file <附件路径>\`。_`
        ]
      } else {
        const fwdFile = this.store.filePath(`fwd-${randomUUID()}.txt`)
        const fwdBody = [
          quoteSummary ? `[引用内容] ${quoteSummary}\n` : '',
          downloaded.length > 0
            ? `[微信附件路径]\n${downloaded.map((d) => `- ${d.path}`).join('\n')}\n`
            : '',
          effectiveText || '请查看上方附件并回答。'
        ]
          .filter(Boolean)
          .join('\n')
        this.store.ensureDirs()
        fs.writeFileSync(fwdFile, fwdBody, { encoding: 'utf-8', mode: 0o600 })

        const subjectShort = effectiveText ? `微信: ${effectiveText.slice(0, 32)}` : '微信附件提问'
        lines = [
          `📱 **微信指定 @${targetBot}**（${timeStr}）`,
          ...(quoteSummary ? [`> 引用：${quoteSummary}`] : []),
          '',
          effectiveText || '（附件消息）',
          '',
          '---',
          '**转发与回传步骤**：',
          `1. 立即执行以下命令将问题转交 **${targetBot}**：`,
          `   \`orca orchestration send --to "bot:${targetBot}" --type question --subject ${JSON.stringify(subjectShort)} --body-file "${fwdFile}"\``,
          `   记下本消息 ID，作为后续回传的原始微信请求 ID。然后使用 \`orca orchestration reply --id <本消息id> --body "已转交 **${targetBot}** 处理，等待回复…"\` 回复即可结束本轮。`,
          `2. 当 **${targetBot}** 回复唤醒你后：提取其回复正文，在最前面加上 \`【${targetBot}】\\n\` 写入临时文件，运行 \`node "${this.cliPath}" send --to "${fromUserId}" --bot "${targetBot}" --history-req <原始微信请求ID> --text-file <临时文件>\` 发回主人微信。`
        ]
      }

      const msgFile = this.store.filePath(`inbound-prompt-${randomUUID()}.txt`)
      this.store.ensureDirs()
      fs.writeFileSync(msgFile, lines.join('\n'), { encoding: 'utf-8', mode: 0o600 })
      try {
        const dispatchedAt = this.clock.wallTime()
        const { requestId } = this.dispatchToOrca({
          targetBot,
          entryBot,
          bodyFilePath: msgFile,
          routingMode,
          subject: effectiveText
            ? `微信${isDirectEntry ? '' : `(@${targetBot})`}: ${effectiveText.slice(0, 32)}`
            : '微信附件消息'
        })
        if (requestId) {
          for (const { history } of items) history.requestId = requestId
          this.trackPendingReq(requestId, {
            botName: targetBot,
            explicit: items.some((item) => item.explicit),
            fromUserId,
            createdAt: first.history.receivedAt ?? first.history.timestamp,
            dispatchedAt,
            responderBot: isDirectEntry ? targetBot : entryBot,
            targetAgent: first.history.agent
          })
        }
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'inbound',
          botName: targetBot,
          snippet: (effectiveText || `[${downloaded.length} 个附件]`).slice(0, 80),
          status: 'ok'
        })
        this.emit()
      } catch (err) {
        const reason = describeOrcaFailure(err, { bot: targetBot })
        for (const { history } of items) {
          history.status = 'error'
          history.error = historyError(reason)
        }
        const logPath = this.writeErrorLog('dispatch', err, {
          targetBot,
          entryBot,
          routingMode,
          fromUserId
        })
        this.log(`Dispatch to Orca failed: ${reason} (detail: ${logPath})`)
        if (!this.hasPendingFrom(fromUserId)) await this.stopTypingNow(baseUrl, token, fromUserId)
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'inbound',
          botName: targetBot,
          snippet: `投递失败(${targetBot}): ${reason}`.slice(0, 160),
          status: 'error'
        })
        this.emit()
        await this.sendLoggedText({
          baseUrl,
          token,
          to: fromUserId,
          text: `⚠️ 投递到 Orca (${targetBot}) 失败：${reason}\n\n完整错误已写入 ${logPath}`,
          contextToken,
          fetchFn: this.fetchFn
        }, targetBot).catch(() => {})
      } finally {
        try {
          fs.unlinkSync(msgFile)
        } catch {}
      }
    } catch (err) {
      for (const { history } of items) {
        history.status = 'error'
        history.error = historyError(err)
      }
      throw err
    } finally {
      for (const { history } of items) this.queueHistory(history)
    }
  }

  // -------------------------------------------------------------------------
  // Orca Reply Forwarder Loop
  // -------------------------------------------------------------------------

  private hasPendingFrom(fromUserId: string): boolean {
    return [...this.pendingReqs.values()].some((item) => item.fromUserId === fromUserId)
  }

  private historyAgent(botName?: string): string | undefined {
    if (!botName) return undefined
    const agent = this.bots.find((bot) => bot.name.toLowerCase() === botName.toLowerCase())?.agent.trim()
    return agent && agent !== 'bot' ? agent : undefined
  }

  private async pollOrcaInboxOnce(account: AccountRecord): Promise<number> {
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const token = account.botToken
    let forwarded = 0

    try {
      // Read every mailbox on this Orca: a plugin worker has no terminal identity, and the
      // terminal used as sender may be gone by the time the bot answers. Replies are matched
      // back to the request this bridge issued, so other agents' mail is ignored below.
      const raw = this.runOrca(
        ['orchestration', 'inbox', '--json', '--full', '--limit', '80'],
        { timeoutMs: 10_000 }
      )
      const parsed = JSON.parse(raw) as {
        result?: { messages?: Record<string, unknown>[]; delivery?: { messages?: Record<string, unknown>[] } }
        messages?: Record<string, unknown>[]
      }
      const messages =
        parsed?.result?.messages || parsed?.result?.delivery?.messages || parsed?.messages || []

      const parsePayload = (
        rawPayload: unknown
      ): { requestId?: string; botAnswer?: { from?: string }; botRequest?: unknown } | null => {
        if (typeof rawPayload === 'string') {
          try {
            return JSON.parse(rawPayload) as {
              requestId?: string
              botAnswer?: { from?: string }
              botRequest?: unknown
            }
          } catch {
            return null
          }
        }
        if (rawPayload && typeof rawPayload === 'object') {
          return rawPayload as {
            requestId?: string
            botAnswer?: { from?: string }
            botRequest?: unknown
          }
        }
        return null
      }

      const now = this.clock.now()
      let consumedNotices: Map<string, number> | undefined
      const answers: Array<{ reqId: string; botFrom: string; bodyText: string }> = []

      for (const m of messages) {
        const payloadObj = parsePayload(m.payload)
        const msgId = String(m.id || '')
        const rawFrom = String(
          (m as { from_handle?: unknown; from?: unknown }).from_handle ||
            (m as { from?: unknown }).from ||
            ''
        ).trim()
        const reqId = payloadObj?.requestId || String(m.thread_id || '')
        const botFrom =
          payloadObj?.botAnswer?.from || (rawFrom.startsWith('bot:') ? rawFrom.slice(4) : '')
        const bodyText = String(m.body || '').trim()

        if (!bodyText || bodyText === 'NO_REPLY') continue
        // Collect Orca's synthetic fallback notices (old: "ended its turn without a reply",
        // 1.4.300+: "ended its turn without answering your question, ...") so we can notify
        // the user after a brief grace window if no real answer arrives.
        if (/\bended its turn without\b/i.test(bodyText)) {
          if (msgId && (consumedNotices ??= this.store.getConsumedFallbackNotices()).has(msgId)) continue
          let matched = reqId
          if (!matched && msgId && rawFrom) {
            const createdAt = inboxTimestamp(m.created_at)
            if (createdAt === null) continue
            matched = this.fallbackNoticeOwners.get(msgId) ?? ''
            if (!this.fallbackNoticeOwners.has(msgId)) {
              // Infer the owner only when a notice can be tied to one question.
              // Include answered questions so a stale notice cannot migrate to a newer request.
              const to = String(m.to_handle || m.to || '')
              const questions = messages.filter((item) => item.type === 'question' &&
                String(item.to_handle || item.to || '') === rawFrom &&
                (!to || String(item.from_handle || item.from || '') === to))
              if (questions.length === 1) {
                const candidate = String(questions[0].id || '')
                const target = this.pendingReqs.get(candidate)
                if (target && createdAt > Math.max(target.createdAt, target.dispatchedAt ?? 0)) matched = candidate
              }
              if (matched) this.fallbackNoticeOwners.set(msgId, matched)
              if (this.fallbackNoticeOwners.size > 500) {
                const oldest = this.fallbackNoticeOwners.keys().next().value
                if (oldest) this.fallbackNoticeOwners.delete(oldest)
              }
            }
            const target = this.pendingReqs.get(matched)
            if (!target || createdAt <= Math.max(target.createdAt, target.dispatchedAt ?? 0)) continue
          }
          if (this.pendingReqs.has(matched)) {
            let fallback = this.fallbackSeenAt.get(matched)
            if (!fallback) {
              fallback = { seenAt: now, fromLabel: botFrom, ids: new Set() }
              this.fallbackSeenAt.set(matched, fallback)
            }
            if (msgId) fallback.ids.add(msgId)
          }
          continue
        }
        if (payloadObj?.botRequest || (msgId && msgId === reqId)) continue

        // Only relay answers to a question this bridge asked; inbox spans every mailbox.
        const reqMeta = reqId ? this.pendingReqs.get(reqId) : null
        const answerLike = Boolean(payloadObj?.botAnswer) || String(m.type || '') === 'status'
        if (!reqMeta || !answerLike) continue
        answers.push({ reqId, botFrom, bodyText })
      }

      // Observe all fallback ids first even if the inbox returns a real answer above a notice.
      for (const { reqId, botFrom, bodyText } of answers) {
        const reqMeta = this.pendingReqs.get(reqId)
        if (!reqMeta) continue
        const delivered = this.store.getDeliveredReqs()
        if (reqId && delivered[reqId]) {
          this.untrackPendingReq(reqId)
          this.store.consumeFallbackNotices(this.fallbackSeenAt.get(reqId)?.ids ?? [])
          this.fallbackSeenAt.delete(reqId)
          continue
        }

        const latestAccount = this.store.getAccount()
        const toUserId = reqMeta?.fromUserId || latestAccount?.ownerUserId || account.ownerUserId
        if (!toUserId) continue

        const contextToken = this.store.getContextTokens()[toUserId]
        const cfg = this.store.getConfig()
        const entryBot = resolveEntryBotName(this.bots, cfg.entryBot)
        const label = botFrom || reqMeta?.botName || ''
        const showPrefix =
          Boolean(label) && (Boolean(reqMeta?.explicit) || label.toLowerCase() !== entryBot.toLowerCase())
        const finalReply = showPrefix ? `【${label}】\n${bodyText}` : bodyText

        this.store.consumeFallbackNotices(this.fallbackSeenAt.get(reqId)?.ids ?? [])
        await this.sendLoggedText({
          baseUrl,
          token,
          to: toUserId,
          text: finalReply,
          contextToken,
          fetchFn: this.fetchFn
        }, label || entryBot, reqId, {
          agent: this.historyAgent(botFrom || reqMeta.responderBot),
          receivedAt: reqMeta.createdAt
        })
        if (reqId) {
          this.store.markDeliveredReq(reqId)
          this.pendingReqs.delete(reqId)
          this.fallbackSeenAt.delete(reqId)
        }
        if (!this.hasPendingFrom(toUserId)) await this.stopTypingNow(baseUrl, token, toUserId)
        forwarded += 1
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'outbound',
          botName: label || entryBot,
          snippet: bodyText.slice(0, 80),
          status: 'ok'
        })
        this.emit()
      }

      // If a tracked request received only an Orca fallback notice and no real answer within
      // the grace window, cancel typing and alert the owner on WeChat instead of hanging.
      for (const [reqId, fallback] of this.fallbackSeenAt) {
        const reqMeta = this.pendingReqs.get(reqId)
        if (!reqMeta) {
          this.fallbackSeenAt.delete(reqId)
          continue
        }

        const delivered = this.store.getDeliveredReqs()
        if (delivered[reqId]) {
          this.untrackPendingReq(reqId)
          this.store.consumeFallbackNotices(fallback.ids)
          this.fallbackSeenAt.delete(reqId)
          continue
        }

        if (now - fallback.seenAt < this.fallbackGraceMs) continue

        const latestAccount = this.store.getAccount()
        const toUserId = reqMeta.fromUserId || latestAccount?.ownerUserId || account.ownerUserId
        if (!toUserId) continue

        const contextToken = this.store.getContextTokens()[toUserId]
        const label = fallback.fromLabel || reqMeta.botName || 'Bot'
        const alertText =
          `⚠️ 【${label}】本轮未正常返回（可能是模型限流、执行器初始化异常或网络波动）。\n` +
          `请稍后重试，或发送 /bots、/use <其他Bot> 切换备用机器人。`

        // Commit notice consumption before notifying. If a worker stops or a
        // send fails midway, replaying the same notice cannot target a new request.
        this.store.consumeFallbackNotices(fallback.ids)
        await this.sendLoggedText({
          baseUrl,
          token,
          to: toUserId,
          text: alertText,
          contextToken,
          fetchFn: this.fetchFn
        }, label, reqId)
        this.store.markDeliveredReq(reqId)
        this.pendingReqs.delete(reqId)
        this.fallbackSeenAt.delete(reqId)
        if (!this.hasPendingFrom(toUserId)) await this.stopTypingNow(baseUrl, token, toUserId)
        forwarded += 1
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'outbound',
          botName: label,
          snippet: '本轮未正常返回，已提醒重试或切换 Bot',
          status: 'error'
        })
        this.emit()
      }
    } catch {}
    return forwarded
  }

  private async runOrcaReplyForwarder(account: AccountRecord, signal: AbortSignal): Promise<void> {
    while (!signal.aborted && this.running) {
      await this.pollOrcaInboxOnce(account)
      await sleep(this.pendingReqs.size > 0 ? 400 : 1500, signal, this.clock)
    }
  }
}
