export type RoutingMode = 'unified' | 'direct'

export type ConnectionState =
  | 'unbound'
  | 'qr_waiting'
  | 'qr_scanned'
  | 'qr_verify_code'
  | 'stopped'
  | 'connected'
  | 'token_expired'
  | 'error'

export interface OrcaBotInfo {
  id: string
  name: string
  agent: string
}

export interface ActivityEntry {
  id: string
  timestamp: number
  direction: 'inbound' | 'outbound' | 'system'
  botName: string
  snippet: string
  status: 'ok' | 'pending' | 'error'
}

export interface HistoryAttachment {
  kind: 'image' | 'file' | 'video'
  path?: string
  fileName?: string
  size?: number
  error?: string
  identity?: { dev: string; ino: string; mtimeNs: string; size: string }
  availability?: 'present' | 'missing' | 'unavailable' | 'remote'
  canPreview?: boolean
  previewError?: string
}

export interface HistoryEntry {
  id: string
  timestamp: number
  direction: 'inbound' | 'outbound'
  botName: string
  text: string
  quote?: string
  attachments: HistoryAttachment[]
  status: 'ok' | 'error'
  error?: string
  requestId?: string
  receivedAt?: number
  agent?: string
  model?: string
  effort?: string
  latencyMs?: number
}

export interface HistoryQuery {
  month?: string
  day?: string
  keyword?: string
  botName?: string
  model?: string
  before?: number
}

export interface HistoryPosition {
  month: string
  id: string
  start: number
  end: number
}

export interface HistoryAttachmentLocator extends HistoryPosition {
  index: number
}

export interface HistoryImageChunk {
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'image/bmp'
  base64: string
  size: number
  nextOffset: number | null
}

export interface HistoryPreview extends HistoryEntry {
  position: HistoryPosition
  hasMoreText: boolean
  hasMoreQuote?: boolean
}

export interface HistoryPage {
  month: string
  months: string[]
  entries: HistoryPreview[]
  before: number
  nextBefore: number | null
}

export interface HistoryText {
  text: string
  nextOffset: number | null
}

export interface QrViewState {
  active: boolean
  status:
    | 'idle'
    | 'wait'
    | 'scaned'
    | 'scaned_but_redirect'
    | 'need_verifycode'
    | 'expired'
    | 'confirmed'
    | 'error'
  message: string
  qrcodeUrl: string
  /** Relative path inside plugin assets/ for <Image>, or empty if unavailable. */
  imagePath: string
  /** Compact Unicode half-block QR fallback (also scannable in terminals/panels). */
  unicodeQr: string
  /** Pure inline SVG QR string for download/export. */
  svgQr: string
  startedAt: number
  needsVerifyCode: boolean
  verifyError: string | null
}

export interface BridgeConfigView {
  routingMode: RoutingMode
  entryBot: string
  defaultBot: string
  autoStart: boolean
}

export interface WeixinSnapshot {
  connectionState: ConnectionState
  bound: boolean
  running: boolean
  botId: string | null
  maskedOwnerUserId: string | null
  baseUrl: string
  savedAt: string | null
  lastError: string | null
  stateDir: string
  qr: QrViewState
  config: BridgeConfigView
  bots: OrcaBotInfo[]
  activity: ActivityEntry[]
}

export interface ConfigUpdateInput {
  routingMode?: RoutingMode
  entryBot?: string
  defaultBot?: string
  autoStart?: boolean
}

export interface PendingReplyInfo {
  requestId: string
  botName: string
  explicit: boolean
  fromUserId: string
  createdAt: number
}

export interface DrainResponse {
  snapshot: WeixinSnapshot
  remainingPending: PendingReplyInfo[]
  pendingReqsFile: string
}

declare module 'orca' {
  interface PluginRequests {
    'weixin.snapshot': { output: WeixinSnapshot }
    'weixin.bots.refresh': { output: WeixinSnapshot }
    'weixin.qr.generate': { output: WeixinSnapshot }
    'weixin.qr.verify': { input: { code: string }; output: WeixinSnapshot }
    'weixin.qr.cancel': { output: WeixinSnapshot }
    'weixin.daemon.start': { output: WeixinSnapshot }
    'weixin.daemon.stop': { output: WeixinSnapshot }
    'weixin.daemon.drain': { input: { timeoutMs?: number } | undefined; output: DrainResponse }
    'weixin.daemon.restart': { output: WeixinSnapshot }
    'weixin.pending': { output: { pending: PendingReplyInfo[]; pendingReqsFile: string } }
    'weixin.account.logout': { output: WeixinSnapshot }
    'weixin.config.update': { input: ConfigUpdateInput; output: WeixinSnapshot }
    'weixin.activity.clear': { output: WeixinSnapshot }
    'weixin.history.page': { input: HistoryQuery; output: HistoryPage }
    'weixin.history.text': { input: HistoryPosition & { offset: number; part?: 'body' | 'quote' }; output: HistoryText }
    'weixin.history.attachment.copy': { input: HistoryAttachmentLocator; output: { copied: boolean } }
    'weixin.history.attachment.image': {
      input: HistoryAttachmentLocator & { offset: number }
      output: HistoryImageChunk
    }
  }
  interface PluginPanelEvents {
    'weixin.state': WeixinSnapshot
  }
}
