# WeChat ClawBot for Orca (`orca-weixin`)

> **Windows 兼容修复分支声明（Fork of [Lukechu88/orca-weixin](https://github.com/Lukechu88/orca-weixin) `v1.0.1`）**
>
> 本仓库基于原作者 `Lukechu88` 的 MIT 开源项目 `v1.0.1`（commit `77a9852`）制作，以下是截至 `v1.0.6` 的 Windows 桌面端 Orca 兼容修复：
> 1. **修复 Windows 下无法识别本地 Orca Bot 的问题**（`src/bridge.ts`）：`resolveOrcaBin()` 增加 Windows 探测逻辑，优先从当前 Electron 宿主目录自动定位 `resources\bin\orca.exe`（以及 `%LOCALAPPDATA%\Programs\Orca` / `Program Files\Orca`），避免裸命令 `orca` 误命中 `Orca.exe` 报 `Cannot find module '.../Orca/bot'`。
> 2. **修复 Windows 下 `PATH` 拼接分隔符问题**（`src/bridge.ts`）：`buildOrcaEnv()` 在 Windows 下使用 `;` 并正确更新大小写不敏感的 `Path` 键，不再用 POSIX `:` 破坏原 `Path`。
> 3. **修复自动创建桥接终端的跨平台保活命令**（`src/bridge.ts`）：Windows 下将 `BRIDGE_TERMINAL_COMMAND` 从 POSIX `while :; do sleep 3600; done` 替换为无 `$` 变量展开风险的 PowerShell 保活循环 `while (1) { Start-Sleep -Seconds 3600 }`（同时兼容 PowerShell 与 cmd）。
> 4. **修复直达模式子会话复用并自动去除 `your owner's agent:` 前缀**（`src/bridge.ts`）：`resolveDirectChatTarget()` 兼容新版 Orca 前缀标题并自动调用 `orca chat rename` 标准化为干净的 `微信 ClawBot`，避免每发一条微信新开空白窗或侧边栏标题被前缀截断。
> 5. **增加 Bot 异常无回复告警机制**（`src/bridge.ts`）：当 Orca 返回 `ended its turn without...` 且宽限窗口内未收到真实回答时，自动取消微信「正在输入」状态并向微信推送明确告警（提示重试或 `/use` 切换 Bot），不再无限假死。
> 6. **补齐 Windows 单元测试与权限断言适配**（`src/bridge.test.ts`、`src/worker.test.ts`）：新增双平台路径/环境变量、前缀子会话复用与无回复告警单测，并在 NTFS 环境下兼容 POSIX `chmod` 位校验。

> 直接在 [Orca](https://orca.stably.ai) 右侧栏图形化连接 **微信 ClawBot（官方腾讯 iLink 协议 `ilinkai.weixin.qq.com`）** 到本机所有 Orca Bot —— 无需云端中转服务器，无需配置 OpenClaw 模型，零第三方运行时依赖，纯本地直连。

[中文文档](#中文指南) | [English Documentation](#english-guide)

---

## 中文指南

### ✨ 核心特性

- **图形化扫码绑定**：在 Orca 右侧栏打开 **WeChat ClawBot** 面板，一键生成内联二维码（纯本地生成 PNG/SVG/字符码，零外部图片请求泄漏），实时显示扫码状态（`等待微信扫码` → `已扫码，请在手机点确认` → `已连接`），原生支持微信 `need_verifycode` 配对数字验证码与 IDC 节点自动切换（`scaned_but_redirect`）。
- **双路由模式自由切换**：
  1. **统一入口模式（Unified Entry Bot）**：所有微信消息统一汇总到所选入口 Bot（如 `WeChat-Bot` / `ClawBot`）的主窗口，在微信中发 `@codex` / `@grok` / `@antigravity` 时由入口 Bot 转发并展示回答卡片，100% 微信对话尽收一窗。
  2. **直达各 Bot 子会话模式（Direct Multi-Bot Sub-chats）**：直接把消息投递到各目标 Bot 的「微信 ClawBot」专属子会话，由后台桥接器自动回传结果。
- **微信内置路由指令**：
  - `/agents` 或 `/bots`：列出本机已安装的 Orca Bot 及当前默认回答 Bot
  - `/use <bot>` 或 `/agent <bot>`：切换默认回答 Bot（如 `/use codex`、`/use grok`）
  - `@<bot> <内容>`：单条消息临时指定某个 Bot 回答（支持别名如 `@ag`、`@gpt`、`@clawbot`）
- **完整官方 iLink 协议能力**：
  - 无损 uint64 JSON 解析（精确保留 `message_id` / `msg_id` / `svr_id`，避免 JS 浮点数精度丢失）
  - 35s 长轮询 `getupdates`、`get_updates_buf` 断点续传、`-14` 登录过期自动提醒
  - 自动「正在输入中」状态保持与回复后取消（`getconfig` + `sendtyping`）
  - 长文本智能分段发送、引用消息（`ref_msg`）与语音转文字（`voice_item.text`）提取
  - AES-128-ECB CDN 加密媒体双向传输（图片、视频、文件附件）
- **独立 CLI 助手 + Agent Skill**：内置零依赖 `bin/orca-weixin.mjs` 与 `skills/orca-weixin/SKILL.md`，Orca Bot 可随时向主人微信推送图片、PDF、压缩包或进度消息。
- **本地聊天记录**：按月保存完整收发正文、附件信息和处理结果，面板可按月份、日期、Bot 和关键词分页查看。
- **隐私与安全模型**：
  - 本地直连腾讯官方 `https://ilinkai.weixin.qq.com`，**零第三方中转服务器**
  - 严格锁定 `allowFrom` 为扫码绑定时的微信主人 `ilink_user_id`，自动拒收其他陌生账号消息
  - 本地凭据目录 `~/.orca-weixin/` 强制 `0700` 权限，凭据文件强制 `0600` 权限

### 🔌 发送方终端与回复读取（orchestration 要求）

`orca orchestration send` 必须知道「谁在发」——它要求一个在线 Orca 终端的 handle，而插件 worker 进程本身没有终端身份（直接调用会得到 `no_active_sender_terminal`）。插件按以下顺序解析发送方，并把最终 handle 记在 `~/.orca-weixin/config.json` 的 `terminalHandle`：

1. `ORCA_TERMINAL_HANDLE` 环境变量（在 Orca 终端里运行时自动存在）
2. `config.json` 里的 `terminalHandle`
3. 标题含 `wechat` / `weixin` / `claw` / `bridge` 的在线终端
4. 以上都没有时，插件自动 `orca terminal create` 一个名为 **WeChat Bridge** 的后台终端（`while :; do sleep 3600; done` + `--keep-open`）并写回配置（60 秒限流，不会每来一条消息就开一个 tab）

机器人回复的读取**不依赖**这个 handle：回复转发轮询用 `orca orchestration inbox --json --full`，再按插件自己发出的 `requestId` 精确匹配，所以发送终端之后被关掉也不会丢回答。

### 🧯 投递失败排查

微信里看到 `⚠️ 投递失败` 时，先看 `~/.orca-weixin/errors.log`（插件自动写入，512KB 轮转、保留末 200KB），里面有完整的 CLI argv、退出码与 stderr。

| 报错关键字 | 含义 | 处理 |
|---|---|---|
| `no_active_sender_terminal` | 插件进程拿不到终端身份 | 删掉 `config.json` 里的 `terminalHandle` 让插件自动重建，或手动填一个在线终端 handle |
| `terminal_not_found` | 目标终端/pane 已关闭 | 在 Orca 里打开该 Bot 的 Home Chat 保持活跃 |
| `No bot named` / `bot_not_found` | 配置里的 Bot 名不存在 | 面板里改「入口 Bot / 默认回答 Bot」，或用 `/bots` 在微信里查当前列表 |
| `ENOENT` | 找不到 `orca` 可执行文件 | 确认 Orca 安装在 `/Applications/Orca.app` |

手动复现一次投递（把 handle 换成 `orca terminal list --json` 里的在线终端）：

```bash
orca orchestration send --from term_xxxx --to bot:你的Bot名 --type question \
  --subject "手动测试" --body-file /tmp/t.txt --json
```

### 🔄 同绑定原地升级与排空（Safe Same-Binding Upgrade）

所有绑定凭据、接收游标和待回传请求都保存在 `~/.orca-weixin/`，且普通停止/升级不会清空它们：
- `account.json`：iLink 绑定凭据（仅执行 **退出绑定 / logout** 时才清除）
- `sync-buf.json`：`get_updates_buf` 接收游标（在每批微信消息投递完成后原子落盘）
- `pending-reqs.json`：尚未回传给微信的请求队列（`0600` 权限，24h 有效期；停止监听时不清空，重启/升级后自动恢复并继续转发）

推荐升级步骤：
1. 在 Orca 命令面板运行 **`WeChat ClawBot: Drain & Stop for Upgrade`**（或点击面板里的 **停止**）：插件会先停止拉取新的微信消息、等待当前批次投递与游标落盘、再对 `orchestration inbox` 做排空转发并等待两个后台循环完全退出。
2. 如需检查或导出尚未完成的待回传请求，执行：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs pending
   ```
3. 升级/重装插件并重新启动监听，原有的绑定、接收游标及未完成的 `pending-reqs.json` 会自动无缝续传。

### 📦 一行命令安装

```bash
orca plugin install https://github.com/Lukechu88/orca-weixin --approve
```

> **关于 Plugin ID 说明**：Orca 保留了 `orca-` 前缀用于官方目录，因此本插件在 GitHub 仓库 `Lukechu88/orca-weixin` 中使用 `"id": "weixin-clawbot"`，安装后的插件标识为 **`lukechu88.weixin-clawbot`**，显示名称为 **WeChat ClawBot**。

### 🚀 快速开始

1. 在 Orca 右侧活动栏点击 **WeChat ClawBot** 图标打开面板（或通过命令面板执行 `WeChat ClawBot: Show Bridge Status`）。
2. 点击 **「生成微信扫码二维码」**，用手机微信扫码并在手机上点击确认。
   - 若微信提示配对数字，直接在面板出现的验证码输入框中输入数字并提交即可。
3. 绑定成功后会自动启动本地监听；你可以随时在面板顶部一键 **停止 / 启动 / 重启** 或 **退出绑定**。
4. 在 **Bot 路由配置** 卡片中选择路由模式（统一入口 / 直达子会话）以及你的入口 Bot、默认回答 Bot。
5. 打开手机微信直接发消息，或试试 `/agents`、`/use codex`、`@grok 帮我总结今天的新闻`！

### 📎 让 Orca Bot 主动向微信发送图片/文件

插件内置了独立的零依赖命令行工具 `bin/orca-weixin.mjs`（与面板共享 `~/.orca-weixin/` 凭据）：

```bash
# 发送文本文件 + 图片/PDF 附件
node <pluginDir>/bin/orca-weixin.mjs send --text-file /tmp/reply.txt --file /path/to/chart.png --file /path/to/report.pdf

# 查看当前绑定状态
node <pluginDir>/bin/orca-weixin.mjs status
```

配套的 Agent 技能文档位于 [`skills/orca-weixin/SKILL.md`](skills/orca-weixin/SKILL.md)。

### 聊天记录

在 Orca 右侧栏打开 **微信聊天记录**。右侧是微信主人发出的消息，左侧是 Bot 或桥接命令的回复。时间按北京时间显示，跨日标注日期，间隔超过五分钟显示时间分割。选择月份及日期后可按 Bot 全名和关键词查询，关键词也匹配完整正文、引用和附件名称。列表每页最多显示 20 条，长正文和长引用均可展开分段阅读。发送成功表示 iLink 已接受该次发送。

记录保存在 `~/.orca-weixin/history/YYYY-MM.jsonl`。设置 `ORCA_WEIXIN_STATE_DIR` 时使用该目录下的 `history/`。日期和月度文件按北京时间划分，每次收发尝试写入一条 JSON 记录，附件保存本地路径或元数据。记录会在退出绑定或清空最近桥接动态后保留，历史从启用此功能后开始积累。

POSIX 系统上，历史目录使用 `0700`，月度文件使用 `0600`。Windows 文件继承父目录的 NTFS ACL，Node 的 POSIX 模式位不会设置 Windows 用户权限。请把状态目录放在由自己控制的私有本地目录，并在需要时通过文件属性的「安全」选项卡检查访问人员。插件沿用目录 ACL、不会自动修改它。并发记录依赖本地文件系统的追加语义，请使用本地磁盘。历史写入由后台处理，短暂写入失败时桥接仍可收发。

主动发送可使用 `--bot <名称>` 标明来源。跨 Bot 回传可同时传入 `--history-req <原始微信请求ID>`，该参数只关联聊天记录。原有 `--req` 还会影响自动回传去重。

附件卡片显示原始文件名（微信有提供时）、类型、已知大小和完整路径。文件移动或删除后仍可复制原路径。PNG、JPEG、GIF、WebP 和 BMP 使用原始字节在气泡中显示，点击原图可放大，同一页最多暂存 24 MiB 的图片内容在内存中，单图上限 8 MiB。只有身份可验证的本地文件可以预览。视频、音频、网络路径和普通文件可复制完整路径。Windows 使用系统剪贴板工具复制路径，其他系统需有可用的桌面剪贴板工具。

同一微信用户向同一有效路由连发消息时，包含附件的消息等待 5 秒，纯文字等待 1.8 秒，续发可延长到首条消息后的 9 秒。下载耗时另计。批次只投递一次，历史仍保留每条原始消息，并关联同一个 Orca 请求 ID。微信内置指令即时处理。自动回传在有待处理请求时每 400 毫秒检查一次，空闲时每 1500 毫秒检查一次。

聊天记录显示已知的 Bot 平台、模型或思考档位，可按模型全名筛选。Orca 1.4.301 的自动回传只有可核实的 Bot 平台，CLI 可以显式传入 `--model` 和 `--effort`。有对应入站请求时，耗时从首条消息到达桥接器算到 iLink 接受完整回复，包含聚合等待。匿名兜底通知必须晚于对应请求的入站与投递时间，已处理的通知会记录 ID 以便重启后去重。

**导出当前页 HTML** 保存当前筛选下已打开的一页。单页离线文件保留气泡、时间、引用、附件和绝对路径，可在浏览器中直接打开。可验证的原图合计内嵌最多 8 MiB，每段正文或引用最多 8 万字符，整页文本最多 40 万字符，文件上限为 16 MiB。达到上限、图片不可用或文本未完整读出时，导出页会提示。准备完成后点击 **保存 HTML** 打开 Orca 的保存对话框。

---

## English Guide

### ✨ Features

- **Native Orca Sidebar GUI (`worker-panel`)**: Built with Orca's native TSX Components panel (supports both light & dark themes automatically) + an out-of-process TypeScript worker with **zero npm runtime dependencies**.
- **Inline Local QR Login**: Generates scannable QR codes locally (pure TypeScript ISO/IEC 18004 encoder producing PNG, SVG, and Unicode fallback — zero external image leaks), displays live scan progress (`Waiting` → `Scanned` → `Connected`), handles IDC redirects (`scaned_but_redirect`), and prompts inline for `need_verifycode` pairing digits.
- **Two Flexible Bot Routing Modes**:
  1. **Unified Entry Bot**: Funnels 100% of WeChat traffic into one chosen Entry Bot's Home Chat (e.g. `WeChat-Bot` / `ClawBot`) and forwards `@codex` / `@grok` / `@antigravity` from there so every WeChat conversation stays visible in one place.
  2. **Direct Multi-Bot Sub-chats**: Routes messages directly to each target bot's dedicated `"微信 ClawBot"` sub-chat.
- **Built-in WeChat Chat Commands**:
  - `/agents` or `/bots` — list local Orca bots and current default
  - `/use <bot>` or `/agent <bot>` — switch the default reply bot
  - `@<bot> <message>` — one-shot routing to a specific bot
- **Full Official Tencent iLink Protocol**:
  - Lossless uint64 JSON parsing (`message_id`, `msg_id`, `svr_id`)
  - 35s long-poll `getupdates` with persisted `get_updates_buf` and `-14` stale-token detection
  - Typing indicator keep-alive (`getconfig` + `sendtyping` `TYPING` / `CANCEL`)
  - Automatic chunking for long replies, quoted message (`ref_msg`) & voice STT (`voice_item.text`) extraction
  - AES-128-ECB CDN upload & download for images, videos, and files
- **Security First**:
  - Connects directly from your machine to `https://ilinkai.weixin.qq.com` — **no cloud relay, no third-party proxy**
  - Strictly locks `allowFrom` to the `ilink_user_id` that scanned the QR code
  - Stores credentials locally under `~/.orca-weixin/` with `0700` directory and `0600` file permissions

### 📦 Install

```bash
orca plugin install https://github.com/Lukechu88/orca-weixin --approve
```

> **Plugin Identity Note**: Orca reserves plugin IDs starting with `orca-` for its official catalog. This repository (`Lukechu88/orca-weixin`) therefore uses `"id": "weixin-clawbot"` in `orca-plugin.json`, installing cleanly as **`lukechu88.weixin-clawbot`** (`WeChat ClawBot`).

### 🚀 Quick Start

1. Open the **WeChat ClawBot** panel in Orca's right sidebar.
2. Click **Generate QR Code (生成微信扫码二维码)** and scan it with WeChat on your phone (enter pairing digits inline if prompted).
3. Pick your routing mode (**Unified Entry Bot** or **Direct Sub-chats**) and select your Entry / Default bots.
4. Message your ClawBot from WeChat — use `@codex`, `@grok`, `/use <bot>`, or `/agents` anytime!

### 🛠️ Development & Verification

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
```

For isolated tests, point `ORCA_WEIXIN_STATE_DIR` at a new temporary directory. On Windows, for example:

```powershell
$weixinTestDir = Join-Path ([System.IO.Path]::GetTempPath()) ('weixin-test-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $weixinTestDir | Out-Null
$env:ORCA_WEIXIN_STATE_DIR = $weixinTestDir
node --test src/history-write.test.mjs
orca plugin validate .
orca plugin test .
```

### 📄 License

MIT © [Lukechu88](https://github.com/Lukechu88)
