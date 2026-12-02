# 4.53 手机 PWA 远程控制（桌面端九件套 + GCP 中继 + 独立 PWA 工程）

> 2026-08-25 落地 · 在家里电脑 Electron 与手机浏览器之间架一条外网通道，让手机能跑会话、批工具审批、看通知、定时任务、切换模型/工作区，且只经一条半哑中继管道、不接触宿主秘密以外的凭证。
>
> 这是把「桌面端多引擎多卡多面板的完整生产力」通过 Web 投射到窄屏的实现 —— 不是「手机端的简化版」，而是「远程桌面客户端」。

## 1. 架构总览

```
家里电脑 (CyberSlots Electron)              GCP VPS                       手机浏览器 (N 台 PWA)
┌────────────────────────────┐    ┌────────────────────────────┐    ┌──────────────────┐
│ src/main/remote/           │    │ Caddy (:443, auto HTTPS)   │    │ mobile/ PWA       │
│  remoteService (WSS host)  │WSS │  /ws → relay.js:9090       │WSS │  RpcClient        │
│  rpcHandler                │───>│  /   → /opt/relay/mobile    │<───│  zustand store    │
│  pairingManager            │    │                            │    │  Pair/Home/       │
│  deviceRegistry            │    │ relay.js                   │    │  Session/Settings │
│  approvalTracker           │    │  host secret: Bearer 校验   │    │  4 tab + Composer │
│  secretStore               │    │  connId 信封路由/广播       │    └──────────────────┘
│  settingsProjection        │    │  不解读业务 payload         │
│  attachmentStore           │    └────────────────────────────┘
│  fsBrowse                  │
│  deviceTransfer            │
│  + remoteIpc/index         │
└────────────────────────────┘
            │
            └─ 旁路：Browser/Computer `setActionTap`、NotificationCenter `setOnChanged`、
                 SessionManager tap（取 batch 后、target 检查前）
```

- **relay 是半哑管道**：无数据库、不解读业务 payload；只做 host 注册认证、connId 信封路由、基础流控与心跳。E2EE 是 Phase 2（与信封机制正交，本期不做）。
- **desktop 验证一切**：deviceToken / invite 校验、会话可见性、busy 预检、参数校验全在主进程，relay 不参与业务决策。
- **desktop 只有一条出站连接**（NAT 后只能出不能入）；多台手机在 relay 侧汇聚，靠 connId 区分逻辑通道，手机协议完全不感知 connId。
- **手机端是独立 React 小项目**（`mobile/`），构建产物部署到 VPS 同机（`/opt/relay/mobile/`）。

## 2. 桌面九件套（src/main/remote/）

| 模块 | 职责 |
|---|---|
| `remoteService.ts` | WSS host 客户端；conns/auth/connId 路由；事件广播/单播；stream 缓冲（`StreamBuffer` 段边界自动注入 `\n\n` 分隔，见 [04-75](04-75-mobile-chat-stream-interleave-and-ux.md)）；reconnect 退避；host secret 重生成 |
| `rpcHandler.ts` | JSON-RPC 派发；`session.*` / `device.*` / `approval.*` / `cron.*` / `notification.*` / `settings.*` / `fs.*`；忙预检；参数校验；nonce 去重；messageId 同步返回 |
| `pairingManager.ts` | 生成 invite（一次性 code + QR）；过期清理 |
| `deviceRegistry.ts` | 设备台账（deviceId / deviceName / tokenHash / lastSeen / 在线 conn）；同设备重复 auth 替换旧 conn |
| `approvalTracker.ts` | 工具审批 / 计划审批的远端投影；filter 可见会话；plan_exit 自动合成 `planDocument` 卡 |
| `secretStore.ts` | host secret 持久化（Windows 上 `safeStorage` 加密）；不可用时 fail-closed |
| `settingsProjection.ts` | `AppSettings` → `PublicSettings` 投影（敏感字段剥离） |
| `attachmentStore.ts` | 手机图片附件落盘（`userData/remote-attachments/<sessionId>/<uuid>.<ext>`） |
| `fsBrowse.ts` | `fs.browse` 远程目录浏览（只读、只列子目录；Windows 枚举盘符） |
| `deviceTransfer.ts` | 已配对设备到另一个浏览器上下文的迁移票（10 分钟一次性 sha256 兑换） |
| `webPushService.ts` | Web Push 系统级离线通知（VAPID 与 safeStorage 加密；Chrome FCM / iOS APNs 直连；订阅列表与脱敏管理，见 [04-94](04-94-web-push-mobile-notifications-and-device-manager.md)） |
| `screencastHub.ts` | 画面观测与推流中枢；Browser/Computer 双源调度、二进制帧分流、触控接管安全闸口，详见 [04-123](04-123-mobile-remote-live-screen-and-binary-screencast.md) |
| `inputUnlock.ts` | 远程触控接管口令安全校验（加盐哈希比对、防爆破速率限制、5 分钟过期） |
| `remoteIpc.ts` | 渲染层 IPC 桥（设置页 push、状态查询） |
| `index.ts` | 组装入口（`initRemoteService` + `registerRemoteIpc`） |

**生命周期**：`main/index.ts` 在 `did-finish-load` 后调 `service.start()`；`before-quit` 调 `service.dispose()`；四个 tap（`engineEvent` / `browser` / `computer` / `notification`）在构造函数注入。

## 3. 中继部署（resources/relay-server/）

- `relay.js`（228 行，零依赖 Node ws 协议）：host 注册、connId 信封、未知 conn 丢弃 + 告警（**绝不降级广播**）、`relay.peerConnected`/`peerGone` 广播、ping/pong 心跳、连接速率限制（30 req/10s burst）；host secret Bearer 校验走 `Authorization` 请求头（不进 URL query）。
- `package.json`：纯依赖 `ws@8.21.1`（与桌面共用）；无业务包。
- `install.sh`：caddy 反代 + systemd unit + systemd hardening（`NoNewPrivileges`/`ProtectSystem`/`ProtectHome`/`PrivateTmp`）。
- 部署路径：`/opt/relay/{relay.js, package.json, mobile/}`；Caddy 自动 HTTPS via sslip.io；PWA 入口 `https://<host>.sslip.io/`。

## 4. 协议 SSOT（src/shared/remote.ts）

- **RPC 方法**：`session.list` / `getMeta` / `getMessages` / `getRuntime` / `warmUp` / `markRead` / `rename` / `setArchived` / `setModel` / `setEffort` / `setMode` / `setPlanMode` / `send` / `cancel` / `workspaceUpdate` / `steer`；`device.transferIssue` / `transferConsume` / `revoke`；`approval.list` / `get` / `answer`；`cron.list` / `upsert` / `delete`；`notification.list` / `clearRead`；`settings.get` / `set`；`fs.browse`。
  - `session.rename` / `setArchived` 是手机端专属能力迁移 —— 桌面 ChatView ⋯ 菜单的同名动作搬到手机端（详见 [04-50-mobile-session-rename.md](04-50-mobile-session-rename.md) 与 [04-71-mobile-swipe-to-archive.md](04-71-mobile-swipe-to-archive.md)）。
- **推送事件**（host → client）：`session.listChanged` / `session.meta` / `session.runtime` / `session.stream` / `session.messages` / `session.turnEnded` / `session.closed`；`approval.new` / `approval.resolved`；`notification.changed`；`device.replaced` / `device.revoked`；`relay.peerConnected` / `peerGone`。
- **类型投影**：`SessionMeta` → `SafeSessionMeta`（剥 `chat?` / `engineSessionId` / 内部 channel 等）；`Message` → `RemoteMessage`（折叠结构、流式 `streaming: true`、`planDoc` 单独标注）。
- **错误码**：`4003` session_closed（已废弃 — closed 在桌面是懒挂起标记，本期收口为不阻拦）/ `4004` session_not_found / `4009` busy / `4010` unauthorized / `4008` device_replaced。

## 5. 手机端 PWA（mobile/）

### 5.1 工程结构

- **独立 Vite + React + Tailwind 工程**（`mobile/package.json` / `tsconfig.json` / `vite.config.ts` / `tailwind.config.ts` / `postcss.config.js`）；构建产物部署到 `/opt/relay/mobile/`。
- **状态层**：zustand `remoteStore`（连接态 + 会话 + 审批 + 通知 + 定时 + dispatching/streaming 缓存 + token 持久化）。
- **持久化**：`mobile/src/store/storage.ts` 自定义 storage adapter（localStorage 不可用时降级 in-memory）。
- **PWA 元信息**：`manifest.json` + `gen-icons.mjs` 生成多尺寸 icon；`index.html` viewport 锁窄屏 + safe-area。

### 5.2 页面（4 tab 主屏）

- `PairPage`：扫码 / 粘贴 invite code → 申请 device token → 跳转 Home。
- `HomePage`：四 tab — **会话**（`SessionCard` 列表 + StatusBadge）/ **审批**（`ApprovalCard` 列表）/ **通知**（`NotificationCard` 列表）/ **定时**（cron 任务）。
- `SessionPage`：会话详情 — header（连接态四点 + 会话标题 + 引擎 + 状态胶囊）/ 消息流（`MessageBubble` + `TurnParts` 折叠）/ Composer（输入 + 控件 + 发送，见 §6）。
- `SettingsPage`：本机设置（设备名 / 自动连接 / 注销）+ 关于。

### 5.3 关键 UI 组件（mobile/src/components/）

| 组件 | 同源 | 职责 |
|---|---|---|
| `BrandSpinner` | 桌面 `BrandSpinner` | 应用级加载动效 |
| `StatusBadge` | 桌面 `StatusBadge` | 五态映射（running/starting=BrandSpinner；interrupted=琥珀点；error=红点；idle=绿点） |
| `EngineIcon` | 桌面 `EngineIcon` | 七引擎品牌字形（codex/kimi/opencode/omp/claude/dsh/antigravity），自绘 SVG 渐变 |
| `MessageBubble` | 桌面 `MessageList` | 用户/AI 气泡；流式 streaming 行内更新 |
| `TurnParts` | 桌面 `foldFinishedTurns` | 回合级二次折叠（process 块归「Worked for Xm Xs」可展开行；trailing text / plan 卡片 / error / system / user 保持可见） |
| `turnFold.ts` | 桌面 `buildStream` | 纯函数：流构建 + 折叠规则（同桌面同款） |
| `ApprovalCard` | 桌面 `PermissionSheet` + 审批卡片 | 工具审批 / 计划审批；选项点按直发 RPC |
| `NotificationCard` | 桌面 `NotificationItem` | 应用内通知中心对应卡片 |
| `SessionCard` | — | 会话列表行（标题 + 引擎 + 模型 + 状态 + 时间） |
| `SessionToolbar` | — | 会话详情顶栏（控件行，详见 §6） |
| `WorkspaceSheet` | 桌面 `SessionWorkspaceDialog` | 会话级工作区调整（查看 / 切换 cwd / 移除 / 经 `fs.browse` 浏览添加；`session.workspaceUpdate` 走统一入口，含信任门/指纹绑定/引擎热重启） |
| `FolderBrowser` | — | `fs.browse` UI 包装（树状展开 + 面包屑 + 选择） |
| `NotificationCard` | 桌面 `NotificationItem` | 同上 |

### 5.4 RPC 客户端（mobile/src/rpc/client.ts）

- WebSocket 连接 + 自动重连（指数退避 1→2→4→…→30s，封顶 60s）；token 复用 `remoteStore.deviceToken`；onmessage 派发到 store。
- **超时分级**：`session.list` 30s / `session.send` 60s / `session.warmUp` 60s / `session.setModel/Effort/Mode/PlanMode` 60s；审批 60s。
- **serverSeq**：递增 sequence id 兜底乱序；store 端按 (sessionId, messageId) 去重。
- **流式回显**：`session.stream` 事件按 turnId 拼接，store 端在 `streamBySession[sessionId]` 缓冲 + invalidateMessages 后整页 refetch（turnEnded 三段式 300ms / 1200ms / 4000ms）。

## 6. 设备迁移（deviceTransfer）

**问题**：iOS 独立 PWA 的 localStorage 与浏览器页签隔离；从 Safari 配对后「添加到主屏」，主屏应用没有任何 device token，每次都要重扫码。

**解法**：已配对设备可申请一张 **10 分钟一次性迁移票**（`device.transferIssue`）；新上下文用 `auth { type: 'transfer', token: <ticket> }` 兑换成新 device token。旧上下文完全不受影响，迁移票不暴露长期 device token。同设备重复申请会作废旧票。

**落地**：`src/main/remote/deviceTransfer.ts`（77 行，sha256 + timingSafeEqual），`mobile/src/pages/SettingsPage` 提供「迁移到主屏」按钮，生成 ticket 后展示给用户在新上下文粘贴。

## 7. 附件上传（attachmentStore）

- 手机相册图片走 `session.send` 的 `attachments: RemoteAttachmentInput[]`；mime 白名单 `image/png|jpeg|webp|gif`（rpcHandler 侧校验 + 数量/总大小限制）。
- 落盘到 `userData/remote-attachments/<sessionId>/<uuid>.<ext>`，**与桌面附件同语义**：历史消息引用稳定路径、不自动删除；目录随会话删除的清理交给 shadowMaintenance/存储页（与 messages/ 同级，不额外治理）。
- 返回本地路径数组进 `prompt()` / `announceUser()` 管线，引擎侧拿到的是文件路径（与桌面文件附件完全一致）。

## 8. 远程目录浏览（fsBrowse）

**问题**：手机无原生目录选择器，逐层浏览桌面文件系统选定项目目录的需求一直存在。

**解法**：`fs.browse(path)` 递归列子目录（不含文件）；Windows 根层枚举盘符（`A:\`–`Z:\` 探测，不可达盘自然淘汰）；posix 只有 `/`。单层扫描上限 1000（防 network 盘/巨型目录拖垮 RPC），超限置 `truncated`。日志只记 method/耗时/成败，**不记路径**。

**安全边界**：仅已配对设备可达（remoteService auth 之后才会进 RpcHandler）；只读、只列子目录、无任何写能力；新建会话的信任门在 `sessions.create` 统一把关。

## 9. 会话级工作区调整（WorkspaceSheet）

- 与桌面 `SessionWorkspaceDialog` 同口径：查看 / 切换工作目录 / 移除 / 经 `fs.browse` 浏览添加。
- 全部动作走 **`session.workspaceUpdate` 唯一入口**（桌面侧含信任门、指纹绑定工作区实体、引擎热重启续接）。
- 错误分流：`ambiguous` = 同集合命中多个工作区实体，选一个重试；`untrusted` = 新根未过信任门，确认后 `trust.confirm` 再重试原动作。

> **与 §4.274 的分工（勿混淆）**：本节是**会话级**工作区调整（改某个会话的目录集合 / active 目录）。
> §4.274（2026-09-28）新增的是**实体级**命名工作区在首页的一级位置组展示与设置框（重命名），
> 且按用户裁决**实体级移除（`workspace.remove`）不在手机端提供** —— 本节 `WorkspaceSheet` 内的
> 「移除」指的是从**当前会话的目录集合**里摘掉某个目录，两者语义与入口完全不同，不要一并下架。

## 10. 连接稳定性 / 错误识别

详见 §13 规格偏差表 — 本期桌面侧三件配套修：

1. **坏密钥不再疯狂重试**：4003/4000 拒绝走 **30 秒固定慢速档**；重连计数只在「健康存活 >60s 的连接」后才清零。
2. **错误可见**：密钥被拒时设置页直接显示红字 `host secret rejected by relay` 提示对账 VPS `/etc/relay.env` 与设置页 Secret 是否一致。
3. **限流器收紧**：原突发 30 太紧，会被 F5 的请求突发误杀；改为突发 60 + 平滑窗口。

## 11. 验证

- `npm run typecheck`（node + web）双配置通过；`tsc --noEmit -p tsconfig.json`（mobile 端）零错误。
- `deviceRegistry.test.ts` + `deviceTransfer.test.ts` + `fsBrowse.test.ts` + `remoteService.multiConn.test.ts` 全绿。
- 端到端：家里电脑 ↔ GCP VPS ↔ iOS Safari/Chrome PWA 真实联通；配对 → 列表 → 进入会话 → 发消息（含图片附件）→ 工具审批 → 切换模型 → 工作区切换 → 设备迁移票 → 注销 全链路跑通。

## 12. 改动文件清单

**桌面侧**：`resources/relay-server/{relay.js,package.json,install.sh}` + `src/main/remote/{remoteService,rpcHandler,pairingManager,deviceRegistry,deviceTransfer,approvalTracker,secretStore,settingsProjection,attachmentStore,fsBrowse,remoteIpc,index}.ts` + `src/main/{browser/BrowserService,computer/ComputerService,notify/NotificationCenter,index}.ts` 接线 + `src/main/config/settings.ts` sanitizeRemoteSettings + `src/main/engine/SessionManager.ts` tap + `src/shared/{remote,ipc,types}.ts` + `src/preload/index.ts` + `src/renderer/src/components/SettingsRemote.tsx` + `src/renderer/src/i18n.ts`。

**手机侧**：`mobile/{package.json,tsconfig.json,vite.config.ts,tailwind.config.ts,postcss.config.js,index.html,public/manifest.json,scripts/gen-icons.mjs}` + `mobile/src/{main,App}.tsx` + `mobile/src/rpc/{protocol,client}.ts` + `mobile/src/store/{remoteStore,storage}.ts` + `mobile/src/pages/{HomePage,PairPage,SessionPage,SettingsPage}.tsx` + `mobile/src/components/{BrandSpinner,StatusBadge,EngineIcon,MessageBubble,TurnParts,SessionCard,SessionToolbar,ApprovalCard,NotificationCard,WorkspaceSheet,FolderBrowser,turnFold}.{tsx,ts}` + `mobile/src/styles/index.css`。

**文档**：`docs/远程控制实施规格.md`（1386 行）+ `docs/远程控制交接.md`（后续对接手 agent 写）。

## 13. 规格偏差表（实测推翻原规格，已收口）

| # | 原规格假设 | 实测真相 | 收口 |
|---|---|---|---|
| 1 | `closed` 是用户可见终态 | `closed` 在桌面是**内部懒挂起标记**（空白会话切引擎/undo 场景设置，注释原话 "revived lazily on first prompt"），桌面对其零特殊处理 | 手机端 `assertNotClosed` 拦截全移除；StatusBadge / Composer 与桌面同口径按普通空闲态 |
| 2 | 手机端模型下拉显示完整 slug | 桌面 `modelDisplayLabel` 去掉 `provider/` 前缀只显示模型名 | 手机端下拉与选中值都走 `modelDisplayLabel` 同口径 |
| 3 | 手机端模型下拉显示设置页隐藏过滤后的列表 | 主进程下发的 available 列表是未过滤的 | `RemoteService.filterHiddenModels` 与桌面 Composer/OpencodeModelPicker 同口径过滤（`antigravityHiddenModels`/`ompHiddenModels`/`opencodeHiddenModels`） |
| 4 | F5 后 session.list 静默失败 → 「正在同步」卡住 | React effect 时序竞态：挂载时连接尚未建立，那次请求早于认证 | 客户端事件绑定提到模块级一次性接线 + ready 后自动补拉 + 每 2.5s 兜底重拉 24 次 |
| 5 | 重新生成 host secret 只换桌面侧 | VPS env 未同步 → 4003 风暴（2 秒一次锤 6 分钟 × 201 次） | 坏密钥识别 + 慢速重试 + 设置页错误提示 |
| 6 | 限流 30 burst | F5 请求突发会误杀连接 | 限流放宽为 60 burst |
| 7 | 移动 PWA localStorage 与浏览器页签共享 | iOS 主屏 PWA 隔离 localStorage | `deviceTransfer` 迁移票 |

## 14. 远端首条消息自动命名（autoTitleRemote，2026-08-26）

**问题**：桌面渲染层 `chatStore.sendPromptTo`（§4.04 已落地）跑一套「首条消息自动命名」——标题仍是默认哨兵（新会话 / New chat）时自动命名，设置 `titleGen.mode === 'ai'` 时异步调主进程 `IPC.titleGenerate`（OpenAI 兼容配置 + 用量记账）生成语义标题。手机 `session.send` 走 `RpcHandler.sessionSend` 直达主进程，**完全绕过渲染层**，结果手机建的会话停在「新会话 / New chat」——设置里配置好的 AI 标题从来没机会跑；且最初双端均采用「先同步落截取式 → 异步 AI 覆盖」，导致开启 AI 标题时视觉上必闪「新会话 → 第一句提问截取 → AI 标题」两跳过渡态。

属「首条自动命名只按『桌面渲染层发送入口』规划、未按『远端路径（手机 / cron / 未来其他入口）也走同名契约』规划」+「AI 模式下过渡态只按『截取式立即占位』粗粒度规划、未按『AI 生效时应由哨兵一步到位落名防闪烁』规划」的功能设计遗漏收口（与 §4.04「session-level 命名契约」、§4.50 / §4.71 / §4.62「桌面能力迁移到手机」同一族 —— 把桌面已成熟契约补到远端路径并双端消除闪烁过渡态）。

**落地（`src/main/remote/rpcHandler.ts` 新增 `autoTitleRemote`）**：

- **入口**：`sessionSend` 在 `sessions.announceUser` 之前调一次 `this.autoTitleRemote(meta.id, text)`（不阻塞，**void fire-and-forget**，与桌面渲染层同节奏 —— 命名失败绝不影响发送链路）；
- **哨兵判断**：`isDefaultTitle(meta.title)` 复用同款 `'新会话' | 'New chat'` 哨兵，非哨兵（如用户已手动命名、已落截取式）直接 return 不重命名；
- **AI 模式一步到位（2026-08-26 收口消除闪烁）**：`settings.titleGen.mode === 'ai'` 且 `cfg.baseUrl/apiKey/model` 齐备时，**不预先落截取式标题**（保留默认哨兵「新会话」等待），异步 `generateTitle(cfg, text, directUsage)` 成功且期间未被改名时一次性重命名为 AI 标题；若 AI 失败（网络/超时/格式）或未配置，才平滑执行 `applyFallback` 落截取式（首条前 24 字）；
- **program 模式立即落名**：未开 AI 模式时直接执行 `applyFallback`（首条前 24 字调 `sessions.rename`），侧栏立即显示、不留空窗；
- **期间被改名放弃**：`autoTitleRemote` 内本地捕获 `startTitle`，AI 返回时再次比对 `currentMeta.title === startTitle`，不等则 return（与桌面 `autoTitleSession` 同口径）。
- **依赖接线**：`RemoteServiceDeps.directUsage?: DirectUsageRecorder` 可选注入（与 `race?: RaceManager` 同款），`src/main/index.ts` 启动期 `initRemoteService({...,directUsage})` 传 `directUsage` 单例；测试/缺省场景传 undefined 即跳过 AI 档、只落截取式，零侵入。
**与桌面渲染层差异**：

| 维度 | 桌面 `chatStore.sendPromptTo` | 远端 `autoTitleRemote` |
|---|---|---|
| 触发位置 | `sendPromptTo` 用户气泡写入前 | `RpcHandler.sessionSend` announceUser 之前 |
| 哨兵判断 | 桌面渲染层 `isDefaultTitle` 同款 | 同款（`'新会话' \| 'New chat'`） |
| 截取式落名 | 直接 `setState` 写 store + IPC `sessionRename` | 走 `SessionManager.rename` 单一入口（同桌面 RPC） |
| AI 生成 | `window.cyberslots.titleGenerate` 经 preload IPC | 同函数 `generateTitle(cfg, text, directUsage)`，主进程直接调 |
| 用量记账 | `directUsage` 由桌面渲染层 tap 注入 | 同款（`directUsage` 由 `initRemoteService` 依赖注入） |
| 期间改名 | store title 实时比对 | `meta.title` 实时读 SessionManager 比对 |

**触发面**：

- 手机 PWA 任意 `session.send`（普通发送 / steer / 计时任务调度 / 图片附件附文）；
- 不影响桌面（桌面渲染层仍走原路径）；
- 不影响 cron（cron 任务已在桌面侧 `session.send` 同链路、经过桌面渲染层）；

**验证**：

- `npm run typecheck`（node + web）双配置通过；
- `RpcHandler` 测试套件（`remoteService.multiConn.test.ts` 等）5 文件 25 例全绿；
- 端到端：手机 PWA 新建会话 → 发首条消息 → 侧栏标题 ≤ 1s 内从「新会话」变为「…前 24 字…」（截取式）；设置开 AI 标题模式 → 首条消息后再 ≤ 15s 内异步覆盖为 AI 短标题（同一 OpenAI 兼容配置生效，与桌面共用 key / model）。

**改动文件**：

- `src/main/remote/rpcHandler.ts`（`generateTitle` / `DirectUsageRecorder` 导入 + `deps.directUsage?` 注入 + `autoTitleRemote` 私有方法 + `sessionSend` 入口调一次）
- `src/main/remote/remoteService.ts`（`RemoteServiceDeps.directUsage?: DirectUsageRecorder` + 透传给 `RpcHandler` 构造）
- `src/main/index.ts`（`initRemoteService({ ..., directUsage })` 启动期注入）

## 15. 手机端思考深度（Effort）切换与 Runtime 状态投影 SSOT 收口（2026-08-29）

**问题**：用户在手机端点击思考深度选择器（`EffortSlider` / `EffortPicker`）切换思考档位（如 `low` / `medium` / `high` / `max` 等）时，滑条界面未发生视觉变动，出现「点击无反应」的现象。

**根因分析**：

1. 手机端切换思考深度触发 RPC `session.setEffort`，桌面端主进程已成功将用户选择写入 `meta.effort`（`SessionManager.setEffort`）并持久化；
2. 桌面端向手机端投影会话运行态视图（`RemoteService.buildRuntimeView(meta)`）时，优先读取的是内存缓存 `c.thinking` 或快照 `snap.thinking` 中的 `current` 字段；
3. 由于未在 `setEffort` 时同步向内存缓存刷入新值，导致 `buildRuntimeView()` 始终返回旧的 `thinking.current`；无论手机端接收 `session.runtime` 推送还是重新发起 `session.getRuntime`，拿到的当前档位均未更新，造成滑条无法联动。

属「远程会话 Runtime 状态投影只按事件/快照缓存优先规划、漏掉了『会话元数据显式 meta.effort 属于用户意图 SSOT、必须在投影时覆盖缓存旧值』」的功能设计遗漏与状态同步收口。

**落地细节（`src/main/remote/remoteService.ts`）**：

- **显式 `meta.effort` 优先覆盖**：在 `RemoteService.buildRuntimeView` 获取 `thinking` 视图后，增加对 `meta.effort` 的有效性校验与覆盖：
  ```ts
  if (thinking) {
    // 显式思考深度覆盖：meta.effort 是用户主动指定的 SSOT，必须优先覆盖缓存/快照中
    // 的旧 current（若在当前可用档位内），防手机端调用 setEffort 后视图仍返回旧值。
    const explicit = meta.effort;
    if (explicit && thinking.available.includes(explicit)) {
      thinking = { ...thinking, current: explicit };
    }
  }
  ```
- **全链路闭环生效**：手机端通过 `session.setEffort` 修改思考深度、模型切换水合、打开会话初次 `session.getRuntime` 以及断线重连拉取快照，均能立即获得与 `meta.effort` 一致的确定视图；
- **值域安全保护**：严格校验 `thinking.available.includes(explicit)`，当切到不支持思考或档位值域不匹配的模型时平滑回落，避免非法状态下发。

**验证**：

- `npm run typecheck`（node + web）双配置通过；
- `npx vitest run src/main/remote/remoteService.multiConn.test.ts` 2 例测试全部 PASS；
- 手机端测试套件 `npx vitest run mobile` 16 个测试套件（67 个用例）全部 PASS。

**改动文件**：

- `src/main/remote/remoteService.ts`（`buildRuntimeView` 增加 `meta.effort` SSOT 覆盖逻辑与防同类缺陷注释）

**模型归属失效与 omp 档位水合补齐（2026-09-13 追加，功能设计遗漏收口，详见 §4.17）**：

- **值域按模型归属失效**：运行时档位值域（`runtime.thinking`）现携带所属模型 `model`；`RemoteService.buildRuntimeView` 投影前按 `thinking.model` 与当前 `models.current` 比对，不符即整份作废回退目录兜底（空值域同样视为无更新），杜绝切模型后手机端仍显示上一个模型的档位；
- **切模型重新水合（`SessionManager.engineEffortsFor` / `rpcHandler.hydrateThinkingCatalog`）**：omp 从「固定 off/auto」改为按模型目录取档（off/auto + 目录 `thinking[]`，默认末档），手机端 `session.setModel` 后立即拿到新模型精细档，而不是只剩基础两档；
- **空模型列表兜底**：`models.update` 空 `available`（omp `setModel` 乐观回发不带值域）不再覆盖已知列表，防手机端模型下拉塌缩为仅当前模型。

**验证**：`npm run typecheck`（node + web）与移动端 `npx tsc --noEmit -p mobile/tsconfig.json` 通过；全量 `npx vitest run` 320 文件 / 2343 用例全绿（含 `src/renderer/src/effort.test.ts` 6 例、`OmpAdapter.test.ts` 新增 4 例）。

**改动文件**：`src/main/remote/remoteService.ts`、`src/main/remote/rpcHandler.ts`、`src/main/engine/SessionManager.ts`、`src/shared/remote.ts`、`mobile/src/rpc/protocol.ts`

## 16. 手机端设置页分类导航体系与引擎默认配置（2026-08-29）

**问题**：手机端设置页随着功能演进变成超长一页式列表，查找不便；且手机端缺少桌面端各引擎新建会话默认模型（`modelId`）与默认思考深度（`effort`）的配置入口与数据目录支持。

**根因与设计**：属「移动端设置页只按初版扁平列表规划、漏掉了『分类 Tab 换行导航架构 + 引擎默认模型与思考深度跨端同构配置』」的功能设计补齐与跨端能力同构。

**落地细节**：
- **桌面端 RPC `engine.settingsCatalog`**（`src/main/remote/rpcHandler.ts` / `remoteService.ts` / `src/main/index.ts`）：聚合各引擎可用模型列表与每个模型支持的思考深度档位（`efforts: string[]`），注入 `OpencodeServerHost` 与 `DshCatalogService` 保持动态同步；
- **协议与安全持久化**（`src/shared/remote.ts` / `mobile/src/rpc/protocol.ts` / `src/main/remote/settingsProjection.ts`）：`PublicSettings` / `PublicSettingsPatch` 补充 `engineDefaults` 投影，`settings.update` 做白名单过滤与深层合并，手机端本地 patch 与 store 乐观更新实现按引擎深层合并防覆盖；
- **7 大分类导航栏**（`mobile/src/pages/SettingsPage.tsx`）：通用 / 权限 / 上下文 / 引擎 / 通知 / 工具 / 设备 换行布局无横向滚动条，按需切换区块；
- **引擎默认卡片**（`mobile/src/pages/SettingsPage.tsx`）：Segmented 切换引擎，下拉选择默认模型（含跟随默认），动态展开默认思考深度选择器并持久化。

详见独立模块文档 [04-96-mobile-settings-categories-and-engine-defaults.md](04-96-mobile-settings-categories-and-engine-defaults.md)。

## 17. 手机端 PWA 独立快捷方式杀后台持久化保障 · localStorage + IndexedDB + Secure Cookie 三层架构与存储诊断（2026-08-29）

**问题**：用户在 Android 手机上将 CyberSlots 移动端 PWA「添加到主屏幕」作为独立应用运行。浏览器页签中直接 F5 刷新不会丢失连接，但在独立桌面快捷方式中，一旦划掉后台（杀后台进程）或系统回收进程后重新打开，经常掉回配对页（`PairPage`），提示需要重新扫码连接，即使输入设备迁移码再次进入，杀后台后仍然重现。

**根因分析**：

1. **移动 OS 沙箱与独立 PWA 激进清理**：Android 等移动操作系统及 Chromium PWA 独立运行时容器，在用户手动划掉多任务卡片（杀后台）或触发低内存杀进程（OOM Killer）时，会激进地清理该独立沙箱域内的 Web Storage（`localStorage`）与 `IndexedDB` 数据库；
2. **双层存储未能抵御进程级回收**：移动端原采用 `localStorage + IndexedDB` 双写机制（`dualStorage`）；当两层存储被系统整库移除后，本地持有的 `deviceToken`、`deviceId`、`relayUrl` 等核心认证凭据完全丢失；
3. **系统网络 Cookie 具备更强持久性**：同源 Cookie（声明 `SameSite=Strict` 与一年长有效期 `Max-Age`）属于系统网络协议栈凭据，在应用沙箱清空 Web Storage 时仍然大概率得到保留；系统此前缺乏基于 Cookie 的降级兜底与双向水合能力。

**黄金判据**：属「移动端远程控制 PWA 凭据持久化设计只规划了 Web Storage 双写、未规划安全 Cookie 降级兜底与机型杀后台恢复」的**功能设计遗漏与稳定性补齐**。

**落地细节**：

1. **`localStorage + IndexedDB + Secure Cookie` 三层持久化架构**（`mobile/src/store/storage.ts`）：
   - **安全子集提取（`cookieSubset`）**：针对浏览器单 Cookie 4KB 大小限制，严格仅提取认证核心字段（`relayUrl`、`hostId`、`deviceToken`、`deviceId`、`deviceName` 与 `version`），将 `queues`（发送队列）与 `drafts`（未发草稿）等易膨胀数据剥离，杜绝超限截断；
   - **三级降级读取与双向水合（`dualStorage.getItem`）**：
     - ① 优先从 `localStorage` 同步读取；
     - ② 若缺失，异步查询 `IndexedDB`，命中后回填 `localStorage` 并返回；
     - ③ 若两层皆无，调用 `readCookie()` 解析 `cyberlots_remote_v1` Cookie，命中后立即自动双向回填至 `localStorage` 与 `IndexedDB`；
   - **Cookie 写入与注销（`writeCookie`）**：认证成功时写入 `SameSite=Strict; Max-Age=31536000${isSecure ? '; Secure' : ''}`；注销或清除凭据时通过 `Max-Age=0` 彻底抹除。
2. **欢迎与配对页实时存储状态诊断行**（`mobile/src/pages/PairPage.tsx`）：
   - 在配对页底部构建时间后追加动态探针诊断：`构建 ... · 存储 L:有/无 · C:有/无 · I:有/无`；
   - 页面初始化时挂载并发探针检测 `localStorage`、`document.cookie` 与 `indexedDB.open('cyberlots-remote')` 三层存留状态，方便排查不同厂商机型的系统级清理行为。
3. **服务器 HTTPS 泛域名与安全 Cookie 协议适配**（中继 `Caddyfile`）：
   - 部署 sslip.io 免费泛域名自动证书与 HTTPS，配置严格的静态资源缓存控制与 WebSocket 反向代理，为移动端提供符合 RFC 6265 的安全 Cookie 运行环境。

**验证**：

- **Playwright 模拟断言**：运行 `probes/cookie-smoke.mjs`，模拟移动端环境在「只清空 localStorage 后重载」与「同时清空 localStorage + 删除 IndexedDB 数据库后重载」两类场景下，均成功从 Cookie 恢复 `deviceToken` 并自动完成免密认证（`hash: #home, local: true`）；
- **真机杀后台实测**：真实 Android 10 Chrome 桌面快捷方式在多次杀后台重启后，主进程日志验证：`client connected` → `auth ok deviceId=... invite=false` 自动免密认证通过，无需重复扫码。

**改动文件**：

- `mobile/src/store/storage.ts`（引入 `cookieSubset`、`readCookie`、`writeCookie` 以及 `dualStorage` 三层读取与写入回填链路）
- `mobile/src/pages/PairPage.tsx`（追加 `storageInfo` 存储三层状态探针诊断行）
- `docs/远程控制交接.md`（更新第 12 条：Secure Cookie 三层持久化说明）

## 18. 内置局域网中继与多归连接（Multi-homing & Built-in LAN Relay）（2026-09-03）

**问题与诉求**：
用户在手机远程控制桌面客户端时，提出在家中同一 WiFi 局域网下无需经过外网公网中继的需求：「远程连接，如果在同一局域网下是不是不需要经过中继？」「桌面不用改配置，出门了改手机上的地址就可以了？」「本机可以做 relay 吗？」「做成应用内开关，手机安装证书可以接受」。

**根因分析与判据**：
1. **单一出站中继假定**：此前 `RemoteService` 设计只维护一条到固定 `relayUrl` 的单一出站 WebSocket 连接，未规划多归（multi-homing）并发接入能力；用户在不同网络环境（家中内网 vs 外出公网）切换时必须手动修改配置并重连；
2. **缺乏内建中继基础设施**：此前 relay 仅支持部署在 Linux VPS 上配合 Caddy 反代，Windows 本机缺乏开箱即用的轻量中继托管能力；
3. **设备台账非受管配置抹掉缺陷**：`deviceRegistry.ts` 在手机端心跳触发 `touchLastSeen` 重写配置时按严格字段白名单重建，遗漏了新加的 `lanRelayEnabled` 开关，导致用户打开局域网中继后不到 1 分钟即被心跳回写静默关闭，属功能设计遗漏与状态同步缺陷；
4. **打包运行时依赖缺失**：内置中继以 `ELECTRON_RUN_AS_NODE` 模式启动 `resources/relay-server/relay.js`，依赖外部 `ws` 模块，打包时未随包捆绑 `node_modules` 导致子进程启动即退出（exit code 1）。

**黄金判据**：属「远程控制通道只按单公共中继规划、漏掉了『多归并发接入 + 内置局域网自签 TLS 中继 + 手机端候选漫游切换 + 设备台账白名单透传』」的**功能设计补齐与架构多归扩展**。

**落地细节**：

1. **多归出站连接与通道隔离架构（`RelayLeg` + `RemoteService`）**（`src/main/remote/relayLeg.ts` / `src/main/remote/remoteService.ts` / `src/shared/types.ts` / `src/shared/remote.ts`）：
   - 抽象出独立出站连接单位 `RelayLeg`，独立维护握手鉴权（Bearer hostSecret）、指数退避重连（1s~30s）、keepalive 半开 TCP 活性检测（20s ping / 60s dead）、健康会话判定（60s 存活才清计数，防坏密钥紧循环）；
   - 多归连接汇聚：桌面维持主地址 `relayUrl` + 最多 4 个额外地址 `relayExtraUrls` + 运行态局域网中继 `activeUrl` 并发在线；
   - 客户端通道采用 `${leg.tag}:${rawConnId}` 命名空间强隔离，彻底防范跨中继同名 connId 碰撞或慢 relay 冒名注入；事件广播与通知自动扇出所有已连接腿；
2. **应用内建局域网中继与自签证书轮转（`LanRelayService`）**（`src/main/remote/lanRelay.ts` / `resources/relay-server/relay.js` / `src/main/remote/remoteIpc.ts` / `src/preload/index.ts` / `src/renderer/src/i18n/domains/settings.ts`）：
   - 一键开关 `settings.remote.lanRelayEnabled`；运行时以 `ELECTRON_RUN_AS_NODE` spawn 本地轻量中继进程（固定端口 9190，内置 TLS 支持）；
   - `selfsigned` 自动生成自签 SAN 证书（覆盖本机当前全部局域网 IPv4、127.0.0.1 及 localhost，有效期 825 天兼容 iOS 证书策略）；局域网 IP 变动时自动重签并通知前端；
   - 提供 `remote:export-lan-cert` IPC，一键导出 CA 证书（.crt）供手机导入信任；桌面端腿直通信任本地证书，免除系统证书库污染；
3. **手机端多归候选漫游与平滑切换**（`mobile/src/rpc/protocol.ts` / `mobile/src/rpc/client.ts` / `src/main/remote/pairingManager.ts`）：
   - 配对二维码（`invite.relays`）与每次 `auth` 握手成功响应携带桌面当前全部就绪中继地址（主地址 + 额外地址 + 局域网地址）；
   - 手机端 `RpcClient` 派发 `onRelays` 事件，设置「设备」页「连接服务器」支持一键切换活跃连接地址（绿点指示当前通道），实现外出 VPS / 在家局域网无缝漫游；后续更演进支持了连接指示器点击唤起 `ServerSelectSheet` 快速切换抽屉；
4. **打包与依赖交付保障（`scripts/dist.mjs` + `electron-builder.yml`）**：
   - `resources/relay-server` 随包打包至 extraResources；`scripts/dist.mjs` 打包前自动执行 `npm install --omit=dev` 安装 `ws` 独立依赖，避免生产环境无法解析 node_modules；优化子进程崩溃错误提取（捕获首个 Error 行）；
5. **设备台账非受管字段白名单透传修复（防开关被抹掉）**（`src/main/remote/deviceRegistry.ts` / `src/main/remote/deviceRegistry.test.ts`）：
   - `touchLastSeen` 在重建配置时全量透传 `lanRelayEnabled`、`relayExtraUrls`、`mobileTheme` 与 `mobileLanguage` 等非受管扩展字段；补充防回归单元测试；
6. **研发规范沉淀**：
   - 在 `AGENTS.md` 移动端设计规范中沉淀第 34 条「跨端设置重写白名单透传守卫（强制）」。

**验证**：
- **单元测试**：`src/main/remote/remoteService.multiRelay.test.ts`（4/4 PASS）、`src/main/remote/deviceRegistry.test.ts`（4/4 PASS）、`src/main/remote/remoteService.terminal.test.ts`（11/11 PASS）；
- **类型检查**：全项目 `npm run typecheck`（node + web + hooks-guard）双配置零错误通过，移动端 `npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过；
- **局域网实测打通**：通过 TLS 诊断探针打通电脑端自签证书与手机端信任，手机端成功完成 TLS 握手返回 `CYBERSLOTS-OK`，中继子进程稳定监听 `:9190 (tls)`。

**改动文件**：
- `src/main/remote/lanRelay.ts`（新建：内置局域网中继服务，负责子进程拉起、自签证书轮转与生命周期）
- `src/main/remote/relayLeg.ts`（新建：单个中继连接腿抽象，封装重连退避、心跳探活与健康判定）
- `src/main/remote/remoteService.ts`（重构为多归多腿连接池与 `${leg.tag}:${rawConnId}` 命名空间路由）
- `src/main/remote/deviceRegistry.ts`（白名单重建透传 `lanRelayEnabled` 防抹掉）
- `src/main/remote/pairingManager.ts`（配对邀请携带 `relays` 候选列表）
- `src/main/remote/remoteIpc.ts`（新增 `remoteExportLanCert` 与 `relayExtraUrls` 参数校验）
- `resources/relay-server/relay.js`（支持 RELAY_TLS_* 内置 TLS 模式与静态目录托管）
- `scripts/dist.mjs` / `electron-builder.yml`（打包前依赖安装与 extraResources 配置）
- `src/shared/types.ts` / `src/shared/remote.ts` / `src/shared/ipc.ts`（多归配置与 IPC 接口定义）
- `src/main/remote/remoteService.multiRelay.test.ts` / `src/main/remote/deviceRegistry.test.ts`（防回归与多归测试）
- `AGENTS.md`（沉淀第 34 条跨端设置白名单透传强制规范）

## 19. 手机端 Header 刷新按钮 Loading 持续态与真实成败反馈收口 + 锁屏回前台僵尸 Socket 探活自愈（2026-09-03）

**问题与诉求**：
1. 用户在手机端点击 Header 刷新按钮时反馈：「这两个刷新按钮，应该是点击后一直loading到成功/失败才结束，现在首页只loading一下」；
2. 随后在会话页测试锁屏后再进入时反馈关键稳定性问题：「我离开pwa，去其他app或者锁屏，再进入pwa就要重连吗？能常驻后台吗？好像在对话页锁屏再进来，更新对话就总失败呢，要去首页更新同步后再进入对话？」。

**根因分析与判据**：
1. **刷新按钮假刷新与成败反馈遗漏**：首页与会话页手动刷新按钮此前仅设计了固定的 600ms 最小旋转动画；断线时 `refreshAll` 或 RPC 立即报错被吞，按钮转 600ms 即停止，给用户造成「只转一下就停」的假刷新错觉；且未根据请求真实成败给予触感反馈（`haptics.notification`）与失败 Toast 提示；
2. **锁屏切后台产生「僵尸 Socket」假就绪态**：移动端操作系统（Android Chrome / iOS PWA）出于省电策略，在锁屏或应用切后台后会挂起页面并强行掐断底层 TCP/WebSocket 连接；但前端浏览器未派发 `onclose` 事件，客户端 `client.state` 仍停留在 `ready` 的虚假就绪态；
3. **盲目全量广播导致 RPC 请求落入黑洞**：原 `ensureForegroundConnection()` 在检测到 `state === 'ready'` 时未加验证便盲目调用 `emitRefresh()` 广播全量刷新，导致大量 RPC 请求直接发往已死连接，每个请求死等 20s 默认超时；
4. **常规心跳判死严重滞后（约 60s）**：客户端 `pingOnce` 必须累积 3 次连续失败（每 20s 一次心跳，总计约 60s）才会触发断线重连；
5. **会话页对账循环早早耗尽报错**：`SessionPage.tsx` 的 `syncForeground()` 仅规划了 8 次 700ms（约 5.6s）的重试窗口，在僵尸 Socket 的 20s 黑洞中早早耗尽报错并弹出「同步未完成 · 点此重试」错误胶囊；用户走到首页时 60s 恰好过去、重连刚好完成，导致误以为「会话页总失败、必须去首页同步才能进对话」；
6. **重连竞态污染**：`forceReconnect()` 在发起关闭旧连接时未摘除 `onopen/onclose/onerror/onmessage` 回调，旧连接异步触发的 `onclose` 事件会把已创建的新连接 `this.ws` 置空并误打回 `reconnecting` 状态。

**黄金判据**：属「Header 刷新按钮只规划静态计时器、未与真实对账结果及成败反馈联动，且移动端回前台机制未防范系统挂起造成的僵尸 Socket 假就绪死锁」的**功能设计遗漏与连接自愈缺陷收口**。

**落地细节**：

1. **短超时探活（`probeAlive`）与僵尸 Socket 识别（`mobile/src/rpc/client.ts`）**：
   - 引入 `probeAlive(timeoutMs: number): Promise<boolean>` 方法；单次发送 `device.ping`（默认 2.5s~3s 短超时）；
   - 探活成功时更新 RTT 延迟并清除失败计数；失败返回 false，且不累积常规失败计数（避免干扰正常心跳退避逻辑）。
2. **回前台探活自愈机制（`mobile/src/rpc/client.ts`）**：
   - 改造 `ensureForegroundConnection()`：检测到 `ready` 状态时，严禁直接广播刷新，先调用 3000ms `probeAlive` 探活；
   - 存活才广播 `emitRefresh()`；探活失败判定为僵尸连接，立即触发 `forceReconnect()` 重建连接，将断线发现与恢复由 ~60s 压缩至 3s 内。
3. **`forceReconnect` 重建加固与旧事件隔离（`mobile/src/rpc/client.ts`）**：
   - 重置重连退避为 1000ms；在调用 `ws.close()` 前彻底摘除旧 WebSocket 的全部事件回调，防范旧 `onclose` 污染新连接；
   - 调用 `rejectAllPending('connection reset')` 快速失败在途黑洞请求，消除 20s 空耗。
4. **会话页对账循环防黑洞与主动建连（`mobile/src/pages/SessionPage.tsx`）**：
   - `syncForeground()` 状态机加固：断线/重连退避时主动调用 `client.ensureForegroundConnection()` 踢掉盲等；
   - ready 态在拉取尾窗前先执行 2500ms `probeAlive`，探死立即 `forceReconnect()` 重新建连并等待重试，彻底杜绝尾窗请求耗满 20s 导致窗口耗尽；
   - `handleManualRefresh` 持续锁定 `manualSyncing` 状态至尾窗增量对账与运行时/队列快照真实收场，并提供真实成败反馈。
5. **Header 刷新按钮 Loading 持续态与真实成败反馈（`mobile/src/pages/HomePage.tsx` / `mobile/src/store/remoteStore.ts`）**：
   - `remoteStore.refreshAll` 改造为返回 `Promise<boolean>` 传递真实成败，失败/超时捕获返回 false；
   - 首页手动刷新按钮在断线时均先执行 `client.forceReconnect()` 并通过 `waitReady(15_000)` 等待连接就绪；
   - loading 状态锁定至对账与心跳全部落地；成功给予 `success` 触感，失败/超时给予 `error` 触感与 `showToast(t('failed'))` 提示。
6. **研发规范沉淀**：
   - 在 `AGENTS.md` 移动端无硬线/无生硬嵌套框一体化规范第 18 条中增补「回前台僵尸 Socket 探活自愈与重建规范」。

**验证**：

- **单元测试**：`mobile/src/pages/HeaderRefresh.test.tsx` 补充 `probeAlive`、`waitReady`、`ensureForegroundConnection` 插桩与探活断言，2/2 PASS；`mobile/src/pages/SessionPage.searchHighlight.test.tsx` 1/1 PASS；
- **生产构建**：`npm run build:mobile` 顺利通过（PWA 图标生成、`tsc` 零错误、`vite build` 产出正常）；
- **类型检查**：全项目 `npm run typecheck`（node + web + hooks-guard 191 个文件）双配置零错误通过。

**改动文件**：

- `mobile/src/rpc/client.ts`（引入 `probeAlive` 短超时探活，`ensureForegroundConnection` 探活后分流，`forceReconnect` 摘除旧 handlers 防污染）
- `mobile/src/pages/HomePage.tsx`（`handleManualRefresh` 增加 `waitReady` 连接等待，loading 持续至真实落地与成败反馈）
- `mobile/src/pages/SessionPage.tsx`（`syncForeground` 循环增加未就绪主动踢建连与 ready 态 2.5s 探活防黑洞，`handleManualRefresh` 增加真实成败反馈）
- `mobile/src/store/remoteStore.ts`（`refreshAll` 改造为返回 `Promise<boolean>` 传递真实网络成败）
- `mobile/src/pages/HeaderRefresh.test.tsx`（补全 mock 插桩与探活断言）
- `AGENTS.md`（更新第 18 条移动端回前台对账与僵尸 Socket 探活规范）

## 20. 手机端已归档会话独立管理页（#archive）与只读查看（2026-09-04）

**问题与诉求**：
1. 此前手机端（PWA）仅拉取并展示未归档的普通会话，一旦会话在电脑端或手机端被归档，在手机端无法查看；
2. 当用户在手机端通过历史通知、浏览器外链或直达路由访问已归档会话时，RPC 抛出 4004 异常并提示「会话不存在」，给用户造成数据丢失的严重误解；
3. 手机端缺少统一的归档会话浏览、还原激活以及二次确认彻底删除的完整管理闭环。

**根因分析与判据**：
1. **RPC 访问拦截一刀切**：原 `requireRemoteSessionOrSidechat` 守卫直接过滤了 `meta.archived` 会话，导致读取历史消息等只读操作被直接拦截；
2. **无归档列表 RPC 与客户端路由**：此前服务端仅提供 `session.list`（只返回未归档普通会话），客户端路由仅有 `#home` / `#session/:id` / `#settings` / `#race/:id`，漏掉了归档列表 `#archive` 与只读查看模式的设计；
3. **黄金判据**：属「远程控制协议与移动端视图只规划了未归档活跃会话、未规划已归档历史沉淀与生命周期管理闭环」的**功能设计遗漏与跨端补齐**。

**落地细节**：

1. **服务端 RPC 接口扩充与只读放行（`src/main/remote/rpcHandler.ts`）**：
   - 新增 `session.listArchived` RPC 方法：仅过滤出 `m.archived && !m.sidechat && !m.raceId` 的已归档普通会话，按 `updatedAt` 降序返回；
   - 新增 `session.delete` RPC 方法：执行 `this.deps.sessions.delete(sessionId)` 彻底物理删除会话与引擎数据；
   - 放宽只读读取守卫：引入 `requireRemoteSessionOrSidechatAllowArchived`，放行 `session.getMessages`、`session.tail`、`session.runtime`、`session.userImages` 等只读数据拉取，使归档会话能够在手机端正常还原历史对话气泡与图文产物。
2. **手机端独立路由与页面（`mobile/src/App.tsx` / `mobile/src/pages/ArchivePage.tsx`）**：
   - `App.tsx` 扩展 `Route` 类型，支持 `#archive` 页面路由；
   - 首页 `HomePage.tsx` 列表底部常驻「已归档会话」快捷入口，并带条数徽标，点击进入 `#archive`；
   - `ArchivePage.tsx` 页面采用移动端无硬线毛玻璃设计，列表支持下拉刷新、引擎 Chip、更新时间、快速还原与删除入口；空态展示「暂无已归档会话」居中引导。
3. **归档会话只读查看页（`mobile/src/pages/SessionPage.tsx`）**：
   - 传入 `archivedView=true` 标记；顶栏展示「已归档」标签与轻柔说明横幅，彻底隐藏输入框与工具栏；
   - 底部常驻「还原会话」与「彻底删除」双操作按钮，提供平滑单手操作体验。
4. **彻底删除防误删二次确认（`mobile/src/components/ConfirmDialog.tsx`）**：
   - 点击彻底删除呼出 `ConfirmDialog`，明确告知「将永久删除此会话及其全部聊天记录与文件变更，不可恢复」，点击确认后方调用 `session.delete`；
   - 还原操作直接调用 `session.setArchived(false)`，成功后乐观更新状态并触发列表刷新。
5. **状态层持久化与加载隔离（`mobile/src/store/remoteStore.ts`）**：
   - 增加 `archivedSessions`、`archivedLoaded`，在 `refreshAll` 与 `refreshArchivedSessions` 中维护；
   - 增加 `restoreArchivedSession` 与 `deleteArchivedSession` 乐观状态机。

**验证**：

- **单元测试**：新增 `mobile/src/pages/ArchivePage.test.tsx`（2/2 PASS：归档列表渲染、空态展示、还原与二次确认删除拦截）与 `mobile/src/pages/SessionPage.archived.test.tsx`；全量 `mobile/src` 40 个测试文件 172 项用例 100% 通过；
- **类型检查**：`npx tsc --noEmit -p mobile/tsconfig.json` 与全项目 `npm run typecheck` 零错误通过；
- **生产构建**：`npm run build:mobile` 顺利构建，静态资源生成完毕。

**改动文件**：

- `src/main/remote/rpcHandler.ts`（新增 `session.listArchived` 与 `session.delete`，只读历史接口放行归档会话）
- `src/main/engine/SessionManager.ts`（`sessionSearch` 扩展 `sessionIds` 白名单过滤）
- `src/shared/ipc.ts`（`SessionSearchRequest` 声明 `sessionIds` 可选参数）
- `mobile/src/App.tsx`（支持 `#archive` 路由分发）
- `mobile/src/pages/ArchivePage.tsx`（新增：手机端已归档会话列表与管理页）
- `mobile/src/pages/HomePage.tsx`（首页底部增加「已归档会话」入口）
- `mobile/src/pages/SessionPage.tsx`（支持 `archivedView` 只读查看模式、顶部提示与底部还原/删除）
- `mobile/src/store/remoteStore.ts`（维护已归档会话数据与还原/删除乐观状态机）
- `mobile/src/rpc/client.ts`（增加 `listArchived` 等 RPC 封装）
- `mobile/src/i18n/zh.ts` / `en.ts` / `types.ts`（补齐归档相关多语言文案）
- `mobile/src/pages/ArchivePage.test.tsx` / `SessionPage.archived.test.tsx`（自动化测试套件）

## 21. 手机端已归档会话全文检索与多维排序（2026-09-04）

**问题与诉求**：
1. 手机端已归档会话管理页（`#archive`）上线后，在归档会话数量较多时，缺乏搜索与排序能力，翻找特定历史结论与方案耗时费力；
2. 移动端需要一套既能进行全文检索，又不会将普通活跃会话与已归档会话混杂在一起的轻量搜索通道；
3. 需要与桌面端对齐的多维排序机制（最近更新、最早更新、标题 A-Z），便于快速按时间或标题查找与整理历史资产。

**根因分析与判据**：
1. **搜索作用域缺失**：桌面远程 RPC `session.search` 默认通过 `isRemoteVisible` 强过滤仅保留未归档普通活跃会话，已归档普通会话被一刀切拦截，移动端如果直接调用查不到任何归档数据；
2. **移动端搜索抽屉缺少归档限定模式**：通用的 `SearchSheet` 此前固定绑定 `sessions` 活跃列表，未支持切换至 `archivedSessions` 数据源；
3. **缺少排序状态机与选择器组件集成**：`ArchivePage` 此前写死按服务端返回顺序平铺，缺少多维排序交互；
4. **黄金判据**：属「移动端已归档会话管理页只规划了基础列表与还原/删除操作、漏掉了全文检索与多维排序整理能力」的**功能设计遗漏与补齐**。

**落地细节**：

1. **服务端 RPC `session.search` 作用域限定与归档定向放行（`src/main/remote/rpcHandler.ts`）**：
   - 入参扩展 `sessionIds?: string[]` 可选字段；
   - 未传入时保持原逻辑：严格经过 `isRemoteVisible` 过滤，排除 archived/sidechat/race 会话；
   - 传入时构造 `scope = new Set(ids.slice(0, 1000))`，仅扫描该范围内的会话，并允许属于该 scope 的已归档普通会话返回结果（仍排除 sidechat 与 race 角色会话）。
2. **`SearchSheet` 全局搜索抽屉支持 `archivedOnly` 模式（`mobile/src/components/SearchSheet.tsx`）**：
   - 属性新增 `archivedOnly?: boolean`；
   - 启用时数据源（本地降级标题过滤、最近会话列表展示）自动切换至 `archivedSessions`；
   - 在线搜索 RPC 调用时自动拼接 `archivedOnly ? { query: q, limit: 100, sessionIds: sessions.map((s) => s.id) } : { query: q, limit: 50 }`，确保搜索范围精确限定在手机端当前的归档会话子集，不挤占普通活跃会话命中名额；
   - 增加 `EMPTY_ARR` 空数组引用守卫，彻底消除 `useSyncExternalStore` 在极端水合竞态下缺失数组可能引发的死循环。
3. **正文命中消息级跳转与高亮引导（`mobile/src/pages/ArchivePage.tsx`）**：
   - 归档页头部右上角新增搜索按钮（`<Search size={16} />`），唤起 `SearchSheet`；
   - 点击正文命中项时，写入 `useRemoteStore.getState().setSearchHighlight({ sessionId, messageId, nonce: Date.now() })`，并导航至 `#session/:id?archive=1`；
   - 归档只读会话页自动挂载 `searchHighlight` 监听，平滑滚动至目标消息并播放视线引导高亮。
4. **移动端归档多维排序选择器（`mobile/src/pages/ArchivePage.tsx`）**：
   - 引入通透毛玻璃抽屉选择器 `MobileSelect`；
   - 提供 3 种排序模式：最近更新（`updatedAt`，默认）、最早更新（`updatedAtAsc`）、标题 A-Z（`title`，拼音与字母排序）；
   - 基于 `useMemo` 驱动 `sortedArchived` 即时重排，保持流畅触觉反馈（`haptics.impact`）。
5. **多语言词条补齐（`mobile/src/i18n/`）**：
   - 补齐 `archivedSearch` 词条（中：`搜索归档会话`，英：`Search archived sessions`）。
6. **研发规范沉淀**：
   - 在 `AGENTS.md` 移动端无硬线/无生硬嵌套框一体化规范中沉淀第 41 条「已归档会话远程搜索白名单放行与归档专属作用域（强制）」。

**验证**：

- **单元测试**：
  - `mobile/src/pages/ArchivePage.test.tsx`：验证归档多维排序即时重排交互，3/3 PASS；
  - `mobile/src/components/SearchSheet.test.tsx`：验证 `archivedOnly` 模式切换至归档会话并携带 `sessionIds` 限定服务端检索，5/5 PASS；
  - 相关测试 5 个文件 13 项用例全部通过（`npm test -- ArchivePage SearchSheet`）。
- **类型检查与构建**：
  - `npm run typecheck`（Node + Web 双配置 + hooks-guard 静态守卫）零错误通过；
  - `npm run build`（桌面端）与 `npm run build --prefix mobile`（移动端 PWA）均顺利打包通过。

**改动文件**：

- `src/main/remote/rpcHandler.ts`（`session.search` 支持可选 `sessionIds` 范围并放行归档普通会话）
- `mobile/src/components/SearchSheet.tsx`（新增 `archivedOnly` 模式、`sessionIds` 传参、`EMPTY_ARR` 竞态守卫）
- `mobile/src/pages/ArchivePage.tsx`（头部搜索按钮、`MobileSelect` 排序切换、正文命中带 `searchHighlight` 跳转）
- `mobile/src/i18n/types.ts` / `zh.ts` / `en.ts`（新增 `archivedSearch` 多语言词条）
- `mobile/src/components/SearchSheet.test.tsx` / `mobile/src/pages/ArchivePage.test.tsx`（单测用例覆盖）
- `AGENTS.md`（沉淀第 41 条规范）

---

## 22. 手机端体验综合补齐（2026-09-06，Goal 目标模式 / 归档批量清理抽屉 / 树形血统导轨 / Worktree 跨端联动）

为提升移动端与桌面端的同构能力与历史数据治理体验，本轮针对移动端（`mobile/` PWA）补齐了四项关键能力：

### 1. 移动端会话目标模式（Goal Mode）与 GoalStatusPill 状态横条
- **交互入口**：在 `SessionPage` 的输入框左侧「＋」加号菜单中新增「目标模式（Goal）」切换项（不支持的引擎整行置灰可点、弹「不支持」提示）；开启后加号右侧浮出金色 Target 状态图标（点击弹 Tip 浮层可退出），输入框发送按钮就地变形为 Target 目标图标；提交即退出模式（桌面 Composer 同语义）；
- **状态横条（`GoalStatusPill.tsx`）**：输入框上方（等待发送队列/赛马行条同槽位）挂载 Goal 状态横条：
  - 状态文案标签五档：目标进行中 / 已暂停 / 已阻塞 / 额度受限 / 预算受限（i18n 双语 `goalPillActive/Paused/Blocked/UsageLimited/BudgetLimited`）；Target 图标 active 态金色、其余淡墨；
  - 轮次进度（仅 DSH）：紧随状态后展示「第 N 轮」（font-sans tabular-nums，主行彻底移除 cap 上限数字以最大化释放弹性空间，契约 263）；
  - 展示当前目标文本内容（单行截断；点击目标标题通过自适应 `ConfirmDialog` 弹出查看清洗后的完整目标正文 —— **只读仅「关闭」**，2026-10-05 校正：复制按钮从未落地；该弹窗传 `backdropBlur={false}` 不模糊底层对话）；
  - 行内排版与垂直对齐：遵循 `AGENTS.md` 行内混排规范并回归移动端 rail 范式 —— 容器采用 `items-center gap-1.5 px-3 py-1.5 text-[11.5px]`，文本项统一 `leading-[20px]`，与 20px Target 图标、28px 触控按钮垂直中心一线贯通（2026-10-05 校正：原 `items-baseline` 配方下 20px 文本盒顶格打包与 28px 按钮错位约 7px）；
  - 耗时计时器（`m:ss`，≥1 小时 `h:mm:ss`）：数据源为引擎结算点推送的 `timeUsedSeconds` 或 DSH 绝对创建时刻 `createdAtMs`，两次推送间本地墙钟外推；模块级 `clockLedger` 按 sessionId 锚定、`shown` 单调不回跳；goal 清除后回收条目；
  - 目标完成（complete）或清除（clear）→ 投影置 `null`，横条即时收起，无完成驻留态；
  - 与计划模式（Plan）严格互斥：激活 Plan 模式时自动让位隐藏，与桌面端 `GoalBar` 交互契约保持一致；
- **协议与投影**：`src/shared/remote.ts` 的 `SessionRuntimeView` 恒携带 `goal?: GoalInfo | null`（`null` = 无活跃 goal）；服务端 `remoteService.ts` 的 `goal.update` 事件分支把快照喂进 runtime 缓存（complete/null → 清 `null`），经 `session.runtime` 推送与 `session.getRuntime` 拉取双通道同构下发；`mobile/src/rpc/protocol.ts` 维护 `RemoteGoalView` 同构精简拷贝。
- **Codex 原生 Goal 运行时中途替换与编辑门禁（2026-09-17 追加，详见 §4.220）**：
  - **GoalStatusPill 编辑按钮门禁**：编辑铅笔按钮接入 `(!busy || goalLiveEdit)` 守卫，Kimi/Claude 等不支持中途替换的引擎在忙碌态下自动隐藏编辑入口，避免产生中途替换误解；Codex 具备官方原生线程级替换能力，在运行中保持编辑入口开放；
  - **SessionPage 发送分流**：目标模式发送识别 `session.capabilities?.goalLiveEdit`，对 Codex 会话跳过本地排队与桌面等待预检，直发 `session.goalSet` RPC 立即在线程生效；
  - **RPC 服务端放行**：`rpcHandler.ts` 的 `sessionGoalSet` 针对 `goalLiveEdit` 会话放行 `running`/`awaiting` 态调用，仅拦截 `dispatching` 与 `undoing`。

### 2. 移动端已归档会话批量管理与清理抽屉（ArchiveCleanupSheet）
- **批量清理入口**：在归档管理页（`ArchivePage.tsx`）右上角搜索按钮左侧新增「批量清理」入口；
- **清理抽屉（`ArchiveCleanupSheet.tsx`）**：采用无硬线通透底衬，支持按时间范围快捷筛选：
  - 7 天前 / 14 天前 / 30 天前 / 全部归档；
  - 实时计算符合筛选条件的会话数量与占用统计；
  - 展开展示即将被清理的会话标题清单预览；
  - 底部提供实色危险大按钮，并配备安全二次确认防误删，一键调用批量删除 RPC 清理历史会话。

### 3. 移动端会话树形拓扑与父子血统导轨（sessionTree.rail）
- **父子分支导轨**：移动端会话列表（`sessionTree.tsx` / `SessionCard.tsx` / `HomePage.tsx`）全面引入树形血统连线导轨；
- **视觉呈现与架构重构**：针对从父会话派生、Fork 或由 Sidechat 分支出来的子会话，导轨（`BranchRail`）移至卡片外层行容器，杜绝 `.collapsible` 内部 `overflow:hidden` 造成的间隙断裂与双重半透明变色；左侧主干与主卡片左边缘共线贯通（`left: 1px`），拐角采用统一的 16px 大圆角（`rounded-bl-[16px]`），导轨采用 11% 极淡微弱墨色；多级分支移除悬空断头线，子分支折叠后父会话图标激活金色品牌 Accent 高亮；
- **层级缩进与呼吸节奏**：留白紧凑收敛至 18px（`pl-[18px]`），最大化保障子卡片横向可用宽度；
- **详见专属架构重构文档**：[04-158-mobile-session-tree-and-branch-rail-polish.md](04-158-mobile-session-tree-and-branch-rail-polish.md)。
### 4. 移动端 Worktree 隔离工作区状态与分支徽标展示
- **首页创建条**：`HomePage` 选定目标项目后，即时通过 `worktree.inspect` 探测该目录是否支持 Git 隔离，并在输入区上方浮出「隔离工作区 (Worktree)」卡片开关；
- **分支徽标与源目录展示**：`SessionPage` 顶部工具栏展示 Worktree 分支胶囊（`worktreeBranch`，如 `cs/0906-ab12`）；点击弹出详情面板，展示映射后的源工程目录（`worktreeSource`），内部物理路径（`userData/worktrees/...`）保持静默不露，保证跨端心智纯净。

**验证**：
- 运行单测 `mobile/src/components/GoalStatusPill.test.tsx`（4/4 PASS）、`mobile/src/pages/SessionPage.goalMode.test.tsx`（3/3 PASS）、`src/main/remote/remoteService.goal.test.ts`（4/4 PASS，goal.update → runtime 投影 active/complete/clear 三态）、`mobile/src/components/ArchiveCleanupSheet.test.tsx`（1/1 PASS）、`mobile/src/components/sessionTree.rail.test.tsx`（2/2 PASS）、`mobile/src/pages/HomePage.worktree.test.tsx`（8/8 PASS）、`mobile/src/pages/SessionPage.worktreeBadge.test.tsx`（2/2 PASS），全部通过。

---

## 23. 手机端 Git Worktree 隔离开发合流全链路（2026-09-07）

此前移动端（`mobile/` PWA）虽然具备了创建 Worktree 隔离会话并在顶栏显示分支胶囊的能力，但合流与冲突解决一直停留在「请回电脑桌面端操作」的只读提示。本轮全面补齐了移动端 Worktree 合流能力，实现与桌面端合流面板的 100% 同构对齐：

### 1. 服务端 5 项合流 RPC 编排与主进程提示词装配（`src/main/remote/rpcHandler.ts`）
- **合流动作 RPC**：新增 `worktree.mergePrecheck`、`worktree.mergeApply`、`worktree.mergeAbort`、`worktree.mergeFinalize` 与 `worktree.mergeDispatch` 5 项方法；
- **全量复用 SessionManager 编排**：合流动作直接调用主进程 `SessionManager.worktreeMerge*`，严格继承忙闸门禁（`status === 'running' || status === 'awaiting' || isDispatching` 阻断返回 4009）、末引用安全卡口（`lastRef` 校验）、原子 fast-forward/CAS 推进与回源反映射热重启；
- **AI 提示词主进程拼装零漂移**：针对「让 AI 提交」与「让 AI 解冲突」操作，由主进程在 `worktree.mergeDispatch` 中统一读取桌面设置中的模板（`settings.worktreePrompts`）与全局语言偏好（`settings.language`），在服务端组装完备提示词后复用 `sessionSend` 内部通道投递（自带 busy 校验、nonce 去重、announceUser 与 dispatching 事件），移动端零提示词模板拷贝，彻底规避跨端文案与指令策略漂移；
- **广播与通知闭环**：`mergeFinalize` 成功后服务端显式补推 `session.updated`，移动端触发 `invalidateMessages` 重新拉取消息，流中即刻呈现系统合流成功总结公告。

### 2. 贴底合流抽屉（`mobile/src/components/WorktreeMergeSheet.tsx`）
- **全状态机镜像**：以 Git 预检数据为唯一状态源，动作完成后重新预检，涵盖全部状态：
  - **loading**：BrandSpinner + 加载状态文案；
  - **未提交改动（dirty）**：展示脏文件清单，单仓库时露出轻柔无边框输入框允许自定义提交标题（默认生成 `feat: ...`），点击「让 AI 提交」一键派发并收起抽屉，反馈移交至会话页；
  - **冲突解决中（conflict）**：列出冲突文件，支持一键「让 AI 解冲突」以及带两段式防误触确认的「放弃合并」；
  - **可合流（mergeable）**：逐仓展示提交计数、behind 提示与冲突预演，配备「合并后删除隔离区并回到主目录」勾选（非末引用时置灰并附说明），主按钮一键合流并自动 finalize；
  - **已并入基线（nothingToMerge / alreadyMerged）**：展示「已并入基线」徽标，末引用时提供「清理并回主目录」；
  - **主仓脏阻断（blocked）**：主仓库存在未提交改动（baseDirtyFiles）时明确提示回电脑端提交或 stash，安全阻断移动端误操作；
- **设计契约守卫**：采用 `Sheet dock` 通透毛玻璃底衬，无硬线、去嵌套框，主按钮实色品牌金 + `active:scale-[0.98]`。

### 3. 会话页合流行条与顶栏徽标联动（`mobile/src/pages/SessionPage.tsx`）
- **输入框上方合流行条**：在输入框上方的 rails 区域（与队列、赛马、Goal 状态条同槽位）挂载合流行条；在隔离区有待合流提交或处于冲突状态时动态展开（`rail-in`）；回合执行中展示 BrandSpinner 11 与「AI 正在处理…」中性墨双层流光；点击整行直接唤出合流抽屉；
- **顶栏徽标交互升级**：顶栏分支胶囊点按动作从单纯弹出 Toast 提示分支名重构为一键唤出 `WorktreeMergeSheet`；
- **多时机对账刷新**：挂载时、回合收尾（`messagesInvalidated`）以及抽屉内动作完成均自动触发预检，确保状态实时精准。

**验证**：
- **单元测试**：
  - `src/main/remote/remoteService.worktreeMerge.test.ts`：10/10 PASS，覆盖可见性、非 worktree 校验、busy 4009、AI 提示词拼装（含 title 注入与 conflict 文件清单）与 finalize 补推；
  - `mobile/src/components/WorktreeMergeSheet.test.tsx`：8/8 PASS，覆盖 loading、dirty 标题输入、dispatch 传参、conflict 放弃确认、mergeable 合流全链路与 cleanup 置灰；
  - `mobile/src/pages/SessionPage.worktreeBadge.test.tsx`：2/2 PASS，覆盖分支徽标点击唤出抽屉与 rails 行条状态交互；
- **全量验证**：全端 `npm run typecheck` 双配置通过，`npm run build:mobile` 构建成功，全量 225 个测试文件 1779 项用例全部通过。


## 24. 移动端低延迟整段加载 RTT 阈值设置与执行中会话上滑贴底解除（2026-09-07）

### 1. 整段加载 RTT 阈值设置与白名单持久化
- **背景与痛点**：移动端在进入会话时，低延迟（如局域网直连或同城 VPS）场景下整段一次性拉取并渲染全量历史消息，相比渐进式（先拉尾窗再向前插）能消除多次分页带来的视口上下颠簸与骨架重排；此前 `FULL_LOAD_RTT_THRESHOLD_MS` 硬编码在代码内部（120ms），既未向用户暴露调优入口，也无法适应 4G/5G、外出中继或不同网络链路的真实网络延迟。
- **设置页数字步进输入（`mobile/src/pages/SettingsPage.tsx`）**：在「关于/信息」分类下的「连接服务器」区块新增「整段加载阈值」卡片，配备 `NumberField` 步进输入框，默认 200ms，支持 50~2000ms 范围自由调控。
- **设置白名单与双端同步（`src/main/remote/rpcHandler.ts` / `src/main/remote/settingsProjection.ts` / `src/shared/types.ts`）**：
  - 桌面 `AppSettings`、投影 `PublicSettings` 以及 `PublicSettingsPatch` 贯通 `fullLoadRttMs?: number`；
  - `rpcHandler.ts` 的 `sanitizeRemotePublicPatch` 对传入数值执行 50~2000 范围合法性钳制校验，安全写回桌面端 `settings.json`；
  - `settingsProjection.ts` 将其作为公开设置下发移动端，未配置时默认兜底 200ms。

### 2. 会话首屏动态加载决策（`mobile/src/pages/SessionPage.tsx`）
- **动态消费设置**：`SessionPage.tsx` 读取 `settings?.fullLoadRttMs ?? FULL_LOAD_RTT_THRESHOLD_MS (200)` 作为低延迟门限；
- **进入会话主动探活**：首屏初始加载 `startInitialLoad` 时，若客户端尚未采集到 RTT 样本，优先发起 1500ms 短超时探活（`probeAlive`）；
- **全量整段到齐再上屏**：当 `client.latencyMs != null && client.latencyMs <= fullLoadRttThreshold` 时，优先以 500 条大页拉取；若条数未满，继续向前按 500 条分页批量拉取直至全量补齐，所有分页到齐后一次性提交状态上屏，彻底消除视口跳变；高于阈值平滑回退为渐进式加载。

### 3. 物理位移方向脱离底部守卫（`mobile/src/pages/SessionPage.tsx`）
- **问题根因**：会话处于执行中（AI 持续推流）时，用户进入会话以极快速度上滑查看历史内容；若触摸手势（`touchstart`/`touchmove`）发生在组件完全挂载前或被浏览器滚动惯性吞掉，贴底状态 `stickToBottomRef` 仍保留为 true，导致后续每一个流式字符或状态更新均触发自动贴底，强行将用户视口拽回底部。该问题在低延迟与高延迟环境下均存在。
- **独立滚动方向判定（`onListScroll`）**：在列表滚动回调中新增不依赖手势事件的物理位移判定守卫：
  ```ts
  const step = prevTop == null ? 0 : el.scrollTop - prevTop;
  const contentShrunk = prevHeight != null && heightNow < prevHeight - 1;
  const near = isNearBottom(el);
  if (!switchGuardRef.current && step < -2 && !contentShrunk && !near) {
    userInterruptRef.current = true;
    upwardGestureRef.current = false;
    downwardIntentRef.current = false;
    if (stickToBottomRef.current) {
      stickToBottomRef.current = false;
      setAtBottom(false);
    }
  }
  ```
- **三重过滤防御**：
  1. `step < -2`：`scrollTop` 真实向历史方向（向上）移动；
  2. `!contentShrunk`：排除 Thinking 思考折叠、代码块收起等内容总高度自然收缩导致的被动位置钳制；
  3. `!near`：当前位置已离开底部阈值区间（`isNearBottom` 为 false）。
  命中后即刻解除贴底，杜绝后续流式推流抢夺用户视口。

**验证**：
- 双端 `npm run typecheck`（Node + Web 双配置及 hooks-guard 静态守卫）零错误通过；
- 移动端 `npm run build` 打包成功；
- 离屏探针模拟会话流式推流，实测高延迟（250ms）与低延迟（10ms）下进入会话立刻上滑、中途上滑与快速上滑均稳定保持用户视口位置，距底距离恒定，贴底解除成功率 100%。

## 25. 移动端首页置顶分组（PinnedGroup）折叠展开交互收口（2026-09-10）

### 1. 需求与背景
在移动端首页（`HomePage.tsx`）中，普通项目分组（ProjectGroup）此前已完整支持点击头部折叠与平滑展开交互，但列表顶部的「置顶对话」（`PinnedGroup`）长期保持为无交互的静态展开卡片。当用户置顶了多个会话时，置顶列表会霸占大部分首屏垂直空间，导致下方活跃的项目分组严重下沉，用户必须大幅滑动才能看到日常工作区。

### 2. 交互设计与状态机对齐
1. **整卡可点击大热区与视觉统一**：
   - 将 `PinnedGroup` 头部改为全宽 `<button onClick={onToggle}>` 交互，维持原先 `px-2.5 py-2` 对称内边距与 `bg-hover` 底衬；
   - 左侧常驻金色图钉（`Pin`）图标，中间为「置顶对话」标题与总数微徽章，右侧新增定宽 13px 旋转箭头（`Ic chevR`），展开时 `rotate(90deg)`、折叠时 `rotate(0deg)`，带 200ms 平滑动效；
2. **平滑折叠容器包裹**：
   - 内部会话列表改由 `<CollapsibleGroup open={!collapsed}>` 容器包裹，依靠 CSS grid-template-rows 实现内容高度自适应平滑开合；
3. **状态持久化与状态机同构**：
   - 状态机完全复用既有的 `collapsedGroups` 集合，引入全局专用虚拟分组键 `const PINNED_GROUP_KEY = '__pinned__'`；
   - 折叠状态自动持久化至 `localStorage`（键 `cs.mobile.home.collapsedProjects`），切换标签页、刷新页面或重新打开 PWA 应用后，用户的折叠/展开偏好恒定保留。

### 3. 验证
- 新增单元测试 `mobile/src/pages/HomePage.pinnedCollapse.test.tsx`（断言置顶头点击切换折叠、Chevron 角度变换、列表挂载/收起与 localStorage 同步更新，全部 PASS）；
- 移动端 `npx tsc --noEmit` 零错误，Vite 构建打包正常。

## 26. 移动端搜索抽屉与弹出菜单同心圆角几何体系收口（2026-09-11）

### 1. 需求背景与痛点
用户在手机端使用全局搜索与各类浮层菜单时，截取实机画面反馈排版与几何不协调问题：「搜索页顶部圆角太大了吧，而且还和搜索输入框圆角不匹配」，并进一步提请「手机端弹出菜单，地毯式排查圆角问题」。

### 2. 根因分析（黄金判据：功能设计遗漏与同心圆角视觉体验收口）
1. **底层抽屉类名去重缺失与生硬覆盖**：
   - 底层抽屉外壳组件 `Sheet.tsx` 的 `dock` 模式此前硬编码拼接了 `rounded-t-[28px]`；
   - 当外部业务组件（如 `SearchSheet.tsx`）通过 `cardClassName` 传递自定义圆角类（`rounded-t-[20px]`）时，由于缺乏 `hasCustomRounded` 过滤守卫且没有引入 `twMerge`，在 CSS 级联规则中后声明的 `rounded-t-[28px]` 永远强制生效，导致搜索页在真机上渲染出高达 28px 的突兀大弧肩；
2. **输入框形态与外壳切角脱节**：
   - 搜索输入框外层使用了 `rounded-[22px]`，在 40px 高度下退化为两端全半圆的跑道胶囊（Pill）；
   - 距抽屉顶边仅 8px（`pt-2`），外壳的大圆角弧线与胶囊左侧的半圆凸出弧线走向截然相反，形成明显的双重圆弧打架与内外形态割裂；
3. **全局浮层菜单地毯式排查发现的圆角畸变与碎片化**：
   - **Tip 浮层严重变形**：`SessionPage.tsx` 中的 `planTipMenu` 与 `goalTipMenu` 卡片高度仅约 44px，却套用了 `rounded-[24px]`，导致整张单行卡片被拉扯成扁长胶囊，左侧文字与右侧退出按钮被 24px 大切角严重挤压；
   - **Popover 菜单普遍偏大圆钝**：`moreMenu`、`titleMenu`、`engineMenu`、`ModelPicker`、`EffortPicker` 等小尺寸弹出菜单（宽仅 240~256px）普遍写死 `rounded-[24px]` 或 `rounded-[22px]`，视觉上呈现出厚重、下垂的“大圆头”；
   - **内层小按钮退化为矮胶囊**：`engineMenu` 内层双列网格按钮高度仅 36px 却使用了 `rounded-2xl`（16px），退化为矮胖椭圆；
   - **排序选项生硬**：`HomePage.tsx` 排序/视图切换浮层内部选项使用了 `rounded-lg`（8px），与全站选项菜单的 12px 节奏不一致。

### 3. 落地细节
1. **`Sheet.tsx` 解绑强制覆盖并收敛默认圆角**：
   - 引入 `hasCustomRounded = cardClassName.includes('rounded-')` 守卫：外部显式传递圆角时不再注入默认圆角，确保外部定制 100% 纯净生效；
   - 默认 dock 抽屉圆角由 28px 收敛为移动端标准优雅的 `20px`（`rounded-t-[20px]`），默认 float 悬浮卡片圆角由 24px 收敛为 `20px`（`rounded-[20px]`）；
2. **`SearchSheet.tsx` 顶栏同心圆角矩形重构**：
   - **外壳**：生效 `rounded-t-[20px]`，消除夸张下垂切角；
   - **输入框**：由全圆角跑道胶囊（`rounded-[22px]`）升级为标准圆角矩形 **`rounded-[14px]`**；
   - **同心几何**：顶栏内边距优化为 `pt-3 pb-2`，外层与内层半径差 $20\text{px} - 14\text{px} \approx 6\text{px}$ 与留白形成完美的同心平行圆弧，彻底根除双重弧线打架，并与下方会话卡片（`rounded-2xl` 16px）保持视觉同构；
3. **Tip 浮层畸变矫正（`SessionPage.tsx`）**：
   - `planTipMenu` 与 `goalTipMenu` 由畸变胶囊 `rounded-[24px] p-2.5` 修正为标准卡片 **`rounded-2xl px-3.5 py-2.5`**（16px）；
   - 恢复平整舒展的卡片气泡质感，消除文字与按钮边缘挤压；
4. **移动端 Popover 操作菜单统一收敛为 `rounded-[20px]`**：
   - `SessionPage.tsx` 的 `moreMenu`、`titleMenu`、`engineMenu` 外壳全部统一为 **`rounded-[20px]`**；
   - `SessionToolbar.tsx` 的 `ModelPicker` 与 `EffortPicker` 外壳统一为 **`rounded-[20px]`**；
   - `HomeMoreMenu.tsx` 首页管理小卡片由 22px 统一为 **`rounded-[20px]`**；
   - 结合 `p-2` ~ `p-2.5` 内边距与内层 `rounded-xl`（12px）选项按钮，全平台达成黄金同心圆角（$20\text{px} - (8\sim 10)\text{px} \approx 12\text{px}$）；
5. **内层选项与网格按钮圆角规范化**：
   - `engineMenu` 内部双列 36px 引擎按钮由 `rounded-2xl` (16px) 修正为 **`rounded-xl` (12px)**，网格排版平整紧凑；
   - `HomePage.tsx` 排序筛选内部选项按钮由 `rounded-lg` (8px) 升级为 **`rounded-xl` (12px)**。

### 4. 研发规范沉淀
- 在根目录 `AGENTS.md` 移动端无硬线/无生硬嵌套框一体化规范中沉淀第 57 条「移动端抽屉与弹出菜单同心圆角几何规范（强制）」。

### 5. 验证
- **单元测试**：`mobile/src/components/SearchSheet.test.tsx` 6 项测试全部通过；移动端全量 57 个测试套件 225 个测试 100% PASS；
- **类型检查**：`npm run typecheck`（Node + Web 双配置 + `hooks-guard` 197 文件静态守卫）零错误通过；
- **生产打包**：`npm run build --prefix mobile` 构建打包通过；
- **视觉验证**：通过无头浏览器离屏渲染生成实测对比图，确认抽屉顶部切角舒展、搜索框与抽屉内外圆弧严格同心、Tip 浮层不再畸变胶囊化、全站弹出菜单圆角视觉语言高度统一。

## 27. 移动端派生会话（Fork/切引擎）系统返回键直达首页（2026-09-11）

### 1. 背景与诉求
用户在手机端（`mobile/` PWA）与 AI 会话时，通过标题菜单「创建分支」（`forkChat`）或「切换引擎」（`forkToEngine`）派生出新会话后，按下手机底部的系统物理返回键、全面屏侧滑手势返回或浏览器后退按钮时，界面倒退回溯到了刚刚的主对话，打破了移动端离开会话直达列表的黄金心智，并在多轮分支场景下形成 3~5 层返回死循环。

### 2. 核心机制
1. **`replaceState` 覆盖主会话历史**：`forkChat` 与 `forkToEngine` 在后端返回新会话后，全面废弃 `location.hash = ...` 压栈，统一升级为 `history.replaceState(null, '', '#session/' + newId)` 并派发 `HashChangeEvent`；原主会话历史帧被新会话原位重写覆盖，历史栈深度恒定保持为 `[#home, #session/新会话]`，系统返回键一步直达首页会话列表；
2. **引擎选择器抽屉发起 RPC 前置立即收起**：用户在抽屉中点击目标引擎发起切换的那一瞬间，前置立即执行 `setShowEnginePicker(false)`，使抽屉对应的 `useBackIntercept` 监听立即注销并在微任务中触发 `history.back()` 将虚拟历史干净出栈；在后端分叉 RPC 期间界面浮现 `正在分叉到 Kimi…` Toast；RPC 返回时历史栈已稳定就位，彻底消除虚拟历史与新会话历史交错竞态；
3. **规范与测试**：在 `AGENTS.md` 沉淀第 69 条「移动端派生会话（Fork/切引擎）历史栈覆盖契约（强制）」；新增专属单元测试 `mobile/src/pages/SessionPage.forkBack.test.tsx`。

> 完整架构设计、状态机拓扑图与代码细节详见独立文档：[04-142-mobile-fork-and-engine-switch-back-to-home.md](04-142-mobile-fork-and-engine-switch-back-to-home.md)。

## 28. 移动端网络层性能优化 · WebSocket 帧压缩 · Caddy 细粒度缓存与预压缩 · 路由与组件级懒加载拆包（2026-09-13）

针对移动端长连接流量开销大、缺乏静态强缓存导致每次打开重新下载全量 JS、首屏包体过大（1.38MB 单包）阻塞解析等性能短板，实施了覆盖全链路的系统级性能优化：
1. **WebSocket 帧压缩（`perMessageDeflate`）**：中继服务 `relay.js` 与桌面端 `remoteService.ts` / `relayLeg.ts` 开启帧压缩（双端 `noContextTakeover` + 1KB 阈值），历史分页与消息列表等大 JSON 帧传输体积降低 70%~90%；
2. **Caddyfile 细粒度缓存控制与静态预压缩**：`/assets/*` 带 hash 静态资源配置 1 年 immutable 强缓存，入口文件（`/`, `/index.html`, `/manifest.json`, `/sw.js`）配置 `no-cache`（ETag 304 保障即时发版），PNG 图片 7 天缓存，注入 HSTS，开启 `file_server { precompressed br gzip }`（VPS 零运行时 CPU 开销），引导开启 UDP 443 放行 HTTP/3；
3. **构建期零依赖预压缩插件**：基于 Node 原生 `zlib` 为 >1KB 的文本产物自动生成 `.br`（质量 11）与 `.gz`（级别 9）静态副本；
4. **依赖拆包与按需懒加载**：Rollup `manualChunks` 提取 `react-vendor` 独立 chunk 保障长期缓存稳定；`PairPage`（带 jsQR）、`SessionPage`、`SettingsPage` 升级为 `React.lazy` 路由级懒加载；`TerminalOverlay`（带 xterm ~300KB）升级为组件级按需懒加载；首屏 JS 体积从 1.38MB 骤降至 557KB（实际传输仅约 146KB brotli），二次打开静态资源近乎零流量消耗。

> 完整技术方案、Caddyfile 配置细节与实测数据对比详见独立模块文档：[04-200-mobile-network-caching-and-bundle-optimization.md](04-200-mobile-network-caching-and-bundle-optimization.md)。

## 29. 桌面端远程连接设置凭据交互容错与状态透明化（2026-09-13）

针对桌面端远程连接设置中 Host Secret 读取失败静默无反馈、未配置凭据虚假显示掩码圆点、未展开隐藏重新生成入口以及中继地址输入框示例 placeholder 引发配置认知混淆等痛点，实施了凭据状态透明化与容错交互收口：
1. **凭据异常就地错误反馈**：`SettingsRemote.tsx` 引入 `secretError` 状态管理，捕获 `showSecret` 与 `regenerateSecret` IPC 异常并就地渲染红字错误提示，彻底消除点击「显示」静默无响应的假死现象；
2. **未配置空态显式化**：绑定 `status.hostSecretPresent` 权威状态，未生成凭据时显式呈现「未配置」（`remoteSecretEmpty`），严禁使用假掩码圆点误导用户；
3. **前置自愈通路**：未展开密钥时并排提供「显示」与「重新生成」按钮，保障在安全存储读取异常时仍可直接触发凭据重置；
4. **输入框纯净化**：移除中继地址输入框 `relayDraft` 的 `placeholder="wss://relay.example.com/ws"` 声明，杜绝与用户真实配置产生视觉认知混淆。

> 完整交互设计、错误状态机与多语言词条详见独立模块文档：[04-204-remote-settings-secret-error-state-and-placeholder-cleanup.md](04-204-remote-settings-secret-error-state-and-placeholder-cleanup.md)。

## 30. 内置局域网中继端口占用自愈与父进程看门狗（2026-09-13）

针对桌面端内置局域网中继（`LanRelayService`，固定端口 9190）在主进程崩溃或强杀后子进程残留霸占端口、新实例启动遭遇 `EADDRINUSE` 死循环等稳定性痛点，落地双层自愈防线：
1. **父进程自杀看门狗（`relay.js`）**：主进程派生子进程时注入 `RELAY_PARENT_PID`，`relay.js` 启动 5 秒周期探活定时器（`process.kill(PARENT_PID, 0)`），主进程消亡后子进程 5 秒内自动退出，不留孤儿；
2. **EADDRINUSE 自动回收与四态分流（`lanRelayReclaim.ts`）**：遭遇端口占用时触发节流异步回收（每分钟最多 1 次），通过 PowerShell 精准查询占位进程四态分流：孤儿进程（`orphan`）直接杀；无窗口僵尸进程（`zombie`）延时 8 秒复探确认后连树强杀；健康实例（`healthy`）与非 relay 进程（`foreign`）绝不误杀。

> 完整架构设计、决策模型与测试探针详见独立模块文档：[04-205-lan-relay-port-reclaim-and-watchdog.md](04-205-lan-relay-port-reclaim-and-watchdog.md)。

## 31. 移动端软键盘动态避让内核盲区保底与布局底盒差值测算（2026-09-13）

针对部分 Android 沉浸式模式/WebAPK 环境下软键盘弹出时完全不派发视口变化信号（盲区内核）导致输入框被完全吞没的跨平台痛点，构建了三层协同的动态避让算法：
1. **布局底盒差值测算**：统一以真实 `document.body.getBoundingClientRect().bottom` 与 `visualViewport` 差值测算遮挡，自适应页面滚动平移与安全区，彻底废除易失的 `clientHeight`；
2. **无信号内核 700ms 盲区保守兜底**：在粗指针设备且聚焦点位于屏幕下半区（>60%）时施加 700ms 探测保底，无几何信号时按 40% 屏高（夹紧在 220~340px）稳固垫高输入区；
3. **动态让位与失焦归零**：一旦检测到真实视口收缩（>120px）或平移（>60px）立即让位给精确值；输入框失焦时立即清零，彻底消除盲打与悬空残留。

> 完整避让算法、状态机与单测用例详见独立模块文档：[04-209-mobile-keyboard-inset-blind-fallback-and-layout-bottom.md](04-209-mobile-keyboard-inset-blind-fallback-and-layout-bottom.md)。

## 32. 移动端 PWA 双端全量构建部署管线与版本强一致性对账（2026-09-17）

### 1. 业务痛点与诉求
移动端 PWA 具备局域网直连（LAN）与云端 VPS 中继（WAN）两种远程控制接入方式。此前两端的构建与发布缺乏统一标准自动化管线：
1. **双端版本脱节与撕裂**：用户在本地构建后容易漏掉云端 VPS 或本地解包目录的静态同步，导致手机访问云端和局域网时看到的构建版本（`version.json` 中的 `buildAt`）不一致；
2. **PWA 缓存顽固与版本滞后**：用户反馈手机端显示的构建时间仍停留在旧版本、重新安装或刷新无法立即获取最新静态资源；
3. **构建环境依赖漂移**：在多分支切换或依赖清理后，直接执行构建容易因缺失 `tsc` 或局部 node_modules 导致构建中断；
4. **网络瞬时抖动缺乏容错**：远程 SCP/SSH 上传过程中偶尔因连接重置（Connection reset）或瞬时超时导致发布中断。

### 2. 核心架构与落地细节
实施了一键式双端全量自动化构建与原子部署管线（`scripts/deploy-all.mjs` + `package.json` 的 `npm run deploy:all`），形成完整的版本对账与热更闭环：

1. **阶段 0：前置依赖自愈探测（`scripts/deploy-all.mjs`）**：
   - 自动化检测根目录与 `mobile/` 目录的 `.bin/tsc`（兼顾 POSIX 与 Windows `.cmd` 扩展名）；
   - 遇到依赖缺失时，脚本自动触发静默 `npm install`（根目录或 `--prefix mobile`）补全编译环境，杜绝因外部环境变动导致的部署中断。
2. **阶段 1：移动端高保真打包（`mobile/`）**：
   - 自动化运行 `scripts/gen-icons.mjs` 重新生成全套各分辨率 PWA 图标与 iOS/Android 启动闪屏；
   - 执行 `tsc --noEmit` 类型硬检查并经 Vite 生产构建产出最新静态资源；
   - 生成携带精准 UTC 时间戳的 `dist/version.json` 作为唯一版本基准。
3. **阶段 2：本地局域网（LAN）原子热更新（`scripts/deploy-lan.mjs`）**：
   - 将打包产物同步至开发态 `resources/relay-server/mobile` 及生产解包态 `dist/win-unpacked/resources/relay-server/`；
   - 中继采用动态磁盘按需读取机制实现无需重启服务的免断连即时热生效；
   - 自动化发起本地 HTTPS 根路径探测与版本对账接口校验，确保本地就绪。
4. **阶段 3：云端 VPS（WAN）原子替换与权限自愈**：
   - 打包生成 `mobile-dist-hk.tgz`，配置 15 秒连接超时（`ConnectTimeout=15`）通过 SCP 上传；
   - 在 VPS 远端执行原子切换序列：解压至临时新目录 `mobile_new` → 递归校准属主权限（`caddy-relay:caddy-relay` / `755`）→ 原子 `mv` 替换目标 `mobile` 目录，杜绝并发请求读到残缺半包；
   - 自动通过 curl 发起线上 HTTP/2 状态与 `/version.json` 的 `buildAt` 对账，打印核验结果。
5. **阶段 4：移动端 PWA 离线缓存击穿与热更闭环**：
   - `mobile/public/sw.js` 确保 `version.json` 与 `index.html` 强制走网络优先（Network First），结合 Caddy 细粒度 `no-cache` ETag 响应，杜绝被 Service Worker 离线缓存死锁；
   - `mobile/src/hooks/useAutoUpdate.ts` 结合设置页构建时间戳检测，支持自动弹出更新气泡并提供手动即时热更刷新入口。

### 3. 验证
1. **双端版本核验**：执行 `npm run deploy:all`，自动完成构建、本地同步与云端 VPS 部署；本地与云端两路 HTTP 200 探测均准确返回完全相同的最新 `buildAt` 字符串与入口脚本哈希；
2. **依赖缺失自愈**：人为移除 `mobile/node_modules/.bin/tsc` 后触发 `npm run deploy:all`，脚本在阶段 0 成功自动捕获并执行补全安装后继续无缝完成全流程；
3. **网络瞬时重试**：验证在遭遇网络重置或连接抖动时支持安全快速重试，无脏文件残留。


## 33. 远程控制身份独立存储与多中继链路分腿状态可视化（2026-09-17，详见 §4.222）

### 1. 业务痛点与事故根因
在 2026-09-15 磁盘写满（ENOSPC）事故中，远程控制模块暴露出两项设计遗漏：
1. **身份数据被连带抹除**：`hostId`、`hostSecretEncrypted` 与 `devices`（配对设备台账）此前存储于 `settings.json`；该文件被写满截断为 0 字节后，启动静默使用默认配置重写，导致桌面身份全部重置，所有已配对手机端 PWA 凭据作废失联；
2. **多中继连通状态黑盒**：桌面设置页的中继状态仅有二元指示（已连接/未连接）；当 VPS 中继由于 Host Secret 失配报 4003 拒绝、而局域网中继（LAN Relay）正常时，卡片整体仍显示绿点「已连接」，单腿报错被掩盖，导致用户无法发现手机外网无法连接的真实原因。

### 2. 核心加固与落地细节
1. **身份独立落盘与防抹守卫（`src/main/config/settings.ts`）**：
   - 抽离不可变远程身份存储至专属权威文件 `userData/remote-identity.json`，与易变偏好设置彻底物理隔离；
   - `SettingsStore` 读取自动合并、写入自动拆分，`settings.json` 落盘投影恒定剥离身份字段；
   - 启动自动检测旧配置执行一次性平滑迁移；
   - 增设防御闸门：空身份补丁自动回填当前持久化身份，绝不因局部偏好写盘误抹设备台账。
2. **设备心跳写盘降频（`src/main/remote/deviceRegistry.ts`）**：
   - 鉴于设备信任窗口长达 168 小时（7 天），将 `touchLastSeen` 持久化节流由 60 秒延长至 1 小时，降低 98% 的无谓磁盘 IO。
3. **中继多链路分腿状态可视化看板（`SettingsRemote.tsx`）**：
   - 聚合状态升级为三态指示：全通绿点「已连接」/ 部分通琥珀点「部分连接 (up/total)」/ 全断灰点「未连接」；
   - 新增分腿清单（Relay Legs List），逐条列出主中继（VPS）、局域网中继与额外多归中继的连接状态点、重连尝试次数与具体的独立报错信息（如 `host secret rejected (4003)`）；
   - 底部常驻 Secret 变更同步指引：提醒用户变更 Host Secret 后必须同步更新 VPS `/etc/relay.env`（`RELAY_HOST_SECRET`）并重启 relay 服务。


## 34. 移动端文件引用与选区批注魔法贴全链路流转与快照查看（2026-09-17，详见 §4.226）

### 1. 业务痛点与设计遗漏
1. **文件引用退化为纯文本**：移动端工作区文件树此前仅能往输入框追加 `name(path)` 纯文本，缺乏结构化胶囊，发送后气泡也是裸路径文本，桌面发出的文件胶囊同步到手机端亦退化为纯文本；
2. **选区快照无法查看**：桌面发出的代码选区、终端选区与页面批注在手机端仅显示简单标签，无法查看代码全文、行号与批注元数据；
3. **回退与编辑状态丢弃**：手机端执行排队编辑或提问级回退时，文件引用无法逆解为胶囊，导致引用丢失。

### 2. 核心架构与落地细节
1. **共享单一真源（`@shared/fileChips.ts` & `@shared/selectionChips.ts`）**：抽离标记生成、前向分词切分、回退逆解提取及选区序列化纯函数，双端严格复用，严禁端侧各自维护；
2. **协议扩展与安全边界**：`RemoteMessage` 扩展 `fileAttachments?: string[]` 与轻量 `selections: RemoteSelectionRef[]` 锚点；主进程 `rpcHandler.ts` 的 `ingestFileAttachments` 严格校验路径在会话工作区根目录范围内；
3. **输入框独立胶囊行（`remoteStore.ts` & `SessionPage.tsx`）**：胶囊独立于 textarea 维护（`draftFiles`），图片行下方横向滚动呈现；发送自动拼装末尾标记；队列入队、steer、队列编辑与提问回退全链路经 `extractFileChips` 原位逆解去标记并恢复胶囊；
4. **气泡原位渲染与工作区文件直达（`MessageBubble.tsx`）**：气泡原位切分渲染 `file-chip` 胶囊，点击直接唤起 `WorkspaceFilesSheet` 抽屉查看该文件代码预览；
5. **选区按需拉取与贴底大抽屉查看（`SelectionViewSheet.tsx`）**：选区快照正文不出主机，点击经 `session.selectionSnapshot` 按需拉取并在贴底通栏抽屉（82vh，`useBackIntercept` 独立返回键栈帧）中展示行号对齐、折行切换、一键复制与超长截断警示。

> 完整实现机制与单测见独立模块文档：[04-226-mobile-magic-chips-flow-and-snapshot-viewer.md](04-226-mobile-magic-chips-flow-and-snapshot-viewer.md)。
> 完整原子写实现机制与单测见独立模块文档：[04-222-atomic-file-persistence-and-remote-identity-isolation.md](04-222-atomic-file-persistence-and-remote-identity-isolation.md)。

## 35. Claude Code 模型友好显示名与网关别名映射单一真源（2026-09-17，详见 §4.230）

### 1. 业务痛点与设计遗漏
1. **暴露裸别名，友好名称缺失**：移动端在选择 Claude 模型时直接显示 CLI 别名 `sonnet`、`opus`、`haiku`、`default` 等裸字符串，缺少桌面端 `Claude Sonnet`、`Claude Opus` 等品牌化友好展示名；
2. **网关别名映射完全不生效**：用户通过本地 `~/.claude/settings.json` 将 `sonnet` 映射至第三方大模型（如 `deepseek-chat` 或 `MiniMax` 并附带自定义 label）时，桌面端正常展示为「`deepseek-chat（Sonnet）`」，但移动端仍仅显示裸别名 `sonnet`，且模型搜索无法检索自定义模型名称；
3. **Default 槽位缺少国际化友好展示**：桌面端 `default` 显示为「`Default（跟随登录）`」，移动端仅显示 `default`。

### 2. 核心架构与落地细节
1. **共享单一真源（`@shared/claudeModelLabels.ts`）**：定义 `CLAUDE_MODELS`、`CLAUDE_LABELS` 与 `claudeModelLabel(alias, custom, lang)` 纯函数，格式化为 `自定义名（别名短名）`（如 `deepseek-chat（Sonnet）`），未映射回落内置友好名且不猜测版本，`default` 槽位区分中英文；
2. **主进程 SessionRuntimeView 统一投影（`remoteService.ts`）**：`buildRuntimeView` 在冷态、事件态与快照态同源补齐 `models.labels`，通过 `readClaudeAliasModelMap` 读取已配置的映射标签，随会话运行态一同下发；
3. **移动端 ModelEffortPicker 与 SessionToolbar 全面接入**：`modelDisplayLabel` 接入 `claudeModelLabel`，结合 `runtime.models?.labels` 与用户当前语言，实现与桌面端 100% 同构的 Claude 模型名称及网关别名呈现与搜索；
4. **多层测试保障与主进程重启降级机制**：覆盖共享格式化、主进程投影、移动端组件与子代理候选 4 套单元测试（17/17 PASS）；桌面打包版主进程无 HMR 需重启生效 labels 广播，未重启前移动端依据单一真源安全降级展示友好别名（`Claude Sonnet` / `Default（跟随登录）`），重启后即时展示网关别名映射。

> 完整实现机制与单测见独立模块文档：[04-230-claude-model-labels-shared-source-and-mobile-parity.md](04-230-claude-model-labels-shared-source-and-mobile-parity.md)。

## 36. 移动端底部栏常驻用量图标与桌面端同构对齐（2026-09-17，详见 §4.238）

### 1. 业务痛点与设计遗漏
1. **高频功能入口深折叠**：移动端首页底栏左侧原仅提供四宫格按钮（`LayoutGrid`），查看用量必须经过弹出卡片二级跳转；
2. **图标语义割裂**：桌面侧栏左下角统一采用圆形仪表盘图标（`<CircleGauge size={15} />`），而移动端更多菜单内曾使用柱状图（`BarChart2`），图标语言不统一；
3. **入口冗余**：用量常驻底部栏后，弹出菜单内部继续堆叠用量造成重复与空间浪费。

### 2. 核心架构与落地细节
1. **底部栏左下角双常驻入口（`App.tsx`）**：采用 `flex items-center gap-2` 容器，在设置按钮左侧常驻布局圆形用量按钮；统一使用 `CircleGauge`（`size={15}`），并赋予 `haptics.impact('light')` 轻震反馈；
2. **桌面端绝对同构对齐**：底栏左侧 `[CircleGauge (用量)] [Settings (设置)]` 顺序、尺寸与视觉语义与桌面端侧栏左下角（`UsageQuickButton` 与 `GearMenu`）100% 同构；
3. **双抽屉互斥关闭状态机**：点击用量打开用量抽屉时自动收起更多菜单；点击设置打开更多菜单时自动收起用量抽屉；
4. **更多菜单去重收口（`HomeMoreMenu.tsx`）**：彻底剔除菜单内部的用量入口与对应属性，菜单精简收敛为系统设置、已归档会话与自动任务三项。

> 完整实现机制与单测见独立模块文档：[04-238-mobile-bottom-bar-usage-icon-and-desktop-parity.md](04-238-mobile-bottom-bar-usage-icon-and-desktop-parity.md)。

## 37. 移动端边到边沉浸式软键盘接管与动效同频体系（2026-09-17，详见 §4.244）

### 1. 业务痛点与设计遗漏
1. **边到边模式避让致盲**：开启切口沉浸（cutout / edge-to-edge）的 Android 独立 PWA 下，键盘弹出时视口不收缩，既有差值计算与盲区 700ms 探测在此类状态下可能失效，导致输入框被键盘遮盖；
2. **逐帧动效追赶与掉帧**：初版接入 VirtualKeyboard API 后，高频 `geometrychange` 回调内执行环境变量测量引发强制样式重排（layout thrashing）；自身 160ms 缓动与输入法原生动画互相追赶导致拉扯不丝滑。

### 2. 核心架构与落地细节
1. **VirtualKeyboard API 主动接管**：引入第三路立体避让信号，声明 `vk.overlaysContent = true` 获得内核级键盘高度推送；
2. **安全区自适应介入门禁**：仅在 `statusBarOverlayInset() > 0`（检测到系统栏被覆盖）时接管，普通模式交由 Chrome 原生 `resizes-content` 处理，零回归；
3. **单例引用计数退订**：多组件共用一份接管实例，全部卸载时安全归还控制权；
4. **热路径防重排优化**：优先读取 `vk.boundingRect.height`，仅在高度 `<= 0` 时兜底探测 `env(keyboard-inset-height)`；
5. **动效同频机制（`data-kb-takeover`）**：接管模式下向根节点打上 `data-kb-takeover="1"`，CSS 熔断垫高过渡（`transition: none`），垫高与输入法内核逐帧完全同频贴合。

> 完整实现机制与单测见独立模块文档：[04-244-mobile-keyboard-virtualkeyboard-api-takeover-and-easing-sync.md](04-244-mobile-keyboard-virtualkeyboard-api-takeover-and-easing-sync.md)。

## 38. 中继链路与代理软件共存：域名解析绕行与直连规则兜底（2026-09-25，详见 §4.262）

用户报障「开着 FlClash 时中继随机掉线，有时像断联」。排查结论：**不是网络差，是代理软件的 fake-ip DNS 把中继的域名解析掐死了** —— 中继域名在客户端就被换成 `198.18.x.x` 假地址，真实解析被推给代理内核，而内核对这些非 CN 地址要等 fallback DoH 返回（实测 **5.3 秒/个**），正好越过 `relayLeg.ts:116` 的 `handshakeTimeout: 10_000`。日志形态是固定不变的 `livedMs ≈ 10005` + `code 1006` + TLS 措辞 —— 错误信息与真因相隔三层，这次排查花了几小时。

**修复两处齐备，缺一不可**（判据：让中继链路全程不需要 DNS，且连接必落 DIRECT）：

1. **域名静态解析** → **Windows hosts**（`C:\Windows\System32\drivers\etc\hosts`）。实测 `dns.lookup` 优先读 hosts（正是 Node `ws` 的解析路径），且不受 TUN、订阅更新、覆写开关影响。修复后解析 **0~9ms** 且返回真实 IP。
2. **直连规则兜底** → 代理软件里加 `GEOIP,lan` + `DOMAIN-SUFFIX,sslip.io` + 两条 `IP-CIDR,<中继IP>/32`，且必须排在 `MATCH` **之前**。**`IP-CIDR` 那条是关键** —— 实测 `sniffer.enable: false`，连接走真实 IP 时 `DOMAIN` 规则不命中，只能靠它。

**FlClash 特定结论**（0.8.98 实测）：机场订阅**不能改文件**（每次订阅更新整份重写），要写它的持久层 —— `database.sqlite` 的全局规则（`profile_id=NULL`，源码 `queryAddedRules` 的 WHERE 含 `profileId.isNull()` → 对每个配置生效）+ Windows hosts。写入两个坑：规则动作要用 drift 枚举名（`DOMAIN_SUFFIX` 而非 `DOMAIN-SUFFIX`），`rules.id` 是 18 位雪花号必须 `CAST AS TEXT` 读写。**不需要重启 FlClash** —— `_setupConfig` 每次都重新查库，切配置即生效。**不要走「退出 FlClash → 改文件」**：本机 `claude` 进程连着 `127.0.0.1:7890` 且 `NO_PROXY` 未设置（退出即自断），且 `minimizeOnExit: true` 下 `savePreferences` 会用内存值覆盖文件。

## 39. 移动端首页赛马提示条左滑隐藏与「有新通知再出现」（2026-09-26，详见 §4.128 同族手势契约）

### 1. 业务痛点与设计遗漏

1. **失败通知永久驻留**：用户在手机端跑了一场未交付的赛马后，首页顶部的金色提示条（「赛马需要处理」）此后**每次打开首页都挂在最上方**。该赛马已终结、已看过、也已决定不再处理，但提示条没有任何退出通道 —— 既不能点掉，也不能左滑，用户只能长期忍受一条对自己已无信息量的横幅；
2. **同族行条早有统一心智，唯独首页提示条缺席**：输入框上方的待办（`PlanWidget`）、代码变更（`ChangesStatusPill`）、影子 git 判拒（`ShadowGitPill`）早已落地「左滑隐藏 → 内容真更新自动重现」的 Snooze 契约（§4.128 / 契约 216），首页赛马提示条是**唯一没接进这套心智的常驻提示**，属功能设计遗漏；
3. **「隐藏」与「永不打扰」的边界未定义**：若只做「永久关闭」，用户会漏掉**同一场赛马重试后再次失败**这类必须知道的新进展；若只做「本次会话内隐藏」，冷启动/换设备又会被同一条旧通知反复打扰。需要一个明确的签名口径来区分「同一条通知」与「新的通知」。

### 2. 核心架构与落地细节

1. **共享单一真源（`@shared/raceNotice.ts`）**：新增纯函数模块，导出 `raceNoticeSignature(race)` 与 `resolveVisibleRaceNotice(race, dismissed)`。签名 = `id | stage | 打断位 | 未交付位 | error 正文 | updatedAt`：
   - **id** —— 换一场赛马就是另一条通知；
   - **stage / 打断位 / 未交付位 / error** —— 同一场赛马的**状态真变化**（流转、被重启打断、异常终结、错误内容改变）必须换签名；
   - **updatedAt** —— 赛马的 `updatedAt` 只由 `RaceOrchestrator.touch()` 在**真实状态写入**时推进（阶段切换 / 产物落定 / 采纳决策 / 重试 / 失败落账 / 角色 spawn），与「有新进展」同义。**这一项是「重试后再次失败仍能通知到」的关键**：不带上它，`stage=done + delivered=false + error` 完全相同的第二次失败会被旧关闭记忆一起吞掉；
   - 该模块只声明两端协议类型的**共有字段子集**（`RaceNoticeLike`），不把任一端协议类型带进 `shared`（与 `changesVisibility` 同口径，`check-reuse` 的 R2 shared 纯净性门禁通过）。
2. **关闭记忆按赛马键控持久化（`remoteStore`）**：新增 `raceNoticeDismissed: Record<raceId, signature>` + `dismissRaceNotice(raceId, signature)`，localStorage 键 `cs.raceNoticeDismissed`，读写走既有 `@shared/dismissedRails` 的解析/序列化真源（脏值丢弃、不抛）。与 `changesDismissed` / `shadowRefusalDismissed` / `planDismissed` 同构：**关掉一次即跨启动记住**，不必每次进首页重新滑。
3. **手势容器复用（`SwipeRail`）**：`SwipeRail` 增加可选 `className` / `style` 透传（外框外观由调用方接管），首页提示条以 `<SwipeRail className="rounded-[18px]" style={金卡背景+描边}>` 包裹，**复用同一套手势动力学**（轻滑 24px 吸附露出「隐藏」胶囊 / 贯穿 110px 直滑隐藏 / 露出态点内容收回 / Toast 撤销），不为首页另写一套滑动手势。外观保持原有圆角金卡，行条内部的按压反馈由 `active:scale-[0.98]` 改为 `active:opacity-90`（缩放会让包裹层与卡片圆角错位）。
   - **顺带修掉一处既有隐患**：分隔线原先写成 `borderTop: separator ? … : undefined`。React 对「长属性 + 分属性同时出现」有明确规则 —— 分属性优先，且 `undefined` 分属性会被视为**清空该长属性**，于是调用方 `style` 里传入的整体 `border` 会被一并抹掉（首页金卡正是这样丢描边的，由新增单测当场抓出）。现改为**按需追加**（`...(separator ? { borderTop: … } : null)`），既有调用方（`separator` 只追加上边线、无自定义 `style`）行为不变。
4. **离场窗口内的竞态守卫（`HomePage`）**：关闭记忆**不在滑动那一刻写**，而是在 `rail-row-out` 动画末尾（210ms）才落库，且以**届时最新**的赛马快照为准 —— 动画窗口内赛马若已换代 / 已推进（签名变化），则放弃落库，让新通知原地留在屏幕上；离场态本身也派生自「正在关闭的签名」（`dismissingRaceSig === 当前签名`），签名一变离场动画自动失效、行条带新内容弹出（与 `ChangesStatusPill` / `ShadowGitPill` 同手法）。
5. **提示条隐藏后空态语义同步**：首页空态判定由 `!activeHomeRace` 改为 `!homeRaceNotice` —— 提示条被用户隐藏后，若列表也为空，应正常显示「暂无会话」，而不是被一条已隐藏的提示条顶住。

### 3. 用户可见行为

| 操作 | 结果 |
| :--- | :--- |
| 首页赛马提示条左滑贯穿 / 轻滑后点「隐藏」 | 提示条平滑离场消失，弹出带「撤销」的 Toast（文案：赛马提醒已隐藏，有新进展时会自动出现） |
| 同一状态再次打开首页 / 重启 PWA | **保持隐藏**（关闭记忆落 localStorage，按赛马 id + 签名键控） |
| 同一场赛马重试后再次失败 | **自动重新浮现**（`updatedAt` 推进 → 签名变化） |
| 赛马进入下一阶段 / 被重启打断 / 换了另一场赛马 | **自动重新浮现** |
| 点 Toast「撤销」 | 立即恢复显示（清空该赛马的关闭签名） |

> 隐藏只作用于**首页提示条**，不影响赛马本体：赛马页入口、会话内输入框上方的 `RaceStatusPill`、侧栏角色状态标记全部照常。

### 4. 验证

1. **共享纯函数单测**（`src/shared/raceNotice.test.ts`，10 例）：签名恒等 / 换代 / 流转 / `updatedAt` 推进 / 打断位 / 未交付位 / 错误内容变化各自换签名，`resolveVisibleRaceNotice` 三分支（无赛马 → null、签名一致 → 隐藏、签名不同 → 展示）；
2. **UI 接线单测**（`mobile/src/pages/HomePage.raceNoticeDismiss.test.tsx`，10 例）：提示条渲染、包裹层圆角金卡外观（圆角/背景/描边在 `SwipeRail` 外框、内层按钮不再裁切）、左滑贯穿后离场并写入关闭签名、同状态保持隐藏、`updatedAt` 推进后重现、换赛马后重现、Toast 撤销恢复、运行中赛马同样可隐藏并在进展后重现、离场动画窗口内赛马已推进时放弃落库（新通知不被旧关闭记忆吞掉）、放弃落库后不留陈旧离场签名（赛马回到同一签名时行条正常可见）；
3. **回归**：`mobile/src/pages` 全量 **225 例 / 42 文件**、既有行条套件（`SwipeRail` 6 / `ShadowGitPill` 6 / `ChangesStatusPill` 11 / `PlanWidget` 7 = **30 例**）、`HomePage.raceStrip` 既有赛马条套件 **3 例** 全绿；`typecheck:mobile` / `check-reuse`（含 shared 纯净性 R2）/ `hooks-guard` 门禁零错误；
4. **防假绿验证**：把 `SwipeRail` 的 `border` 修复改回 `undefined` 写法 → 新增单测**立刻变红**（`expected '' to contain 'rgba(0, 0, 0, 0.1)'`），证明该断言真正守着这条行为而非同义反复。

### 5. 改动文件清单

| 文件路径 | 改动说明 |
| :--- | :--- |
| `src/shared/raceNotice.ts` | 新增：提示签名与可见性判定纯函数（跨端唯一真源） |
| `src/shared/raceNotice.test.ts` | 新增：签名与可见性契约单测（10 例） |
| `mobile/src/components/SwipeRail.tsx` | `className` / `style` 透传，供调用方接管外框外观（首页金卡） |
| `mobile/src/pages/HomePage.tsx` | 提示条接入 `SwipeRail` + 关闭记忆 + 离场竞态守卫 + 空态判定改用可见性结果 |
| `mobile/src/store/remoteStore.ts` | `raceNoticeDismissed` 状态与 `dismissRaceNotice`，localStorage 键 `cs.raceNoticeDismissed` |
| `mobile/src/i18n/{zh,en,types}.ts` | 新增 `raceNoticeDismissToast` 词条 |
| `mobile/src/components/SwipeRail.test.tsx` | 新增 2 例：调用方 `style` 的四边描边不被 `separator` 抹掉、未传 `style` 时保持原 rails 外观 |
| `mobile/src/pages/HomePage.raceNoticeDismiss.test.tsx` | 新增：左滑隐藏与新通知重现的 UI 契约单测（10 例） |

> 完整因果链、其它代理软件的等价配置、验证方法与明确不做的边界见独立模块文档：[04-262-relay-proxy-coexistence-dns-bypass.md](04-262-relay-proxy-coexistence-dns-bypass.md)。
## 40. 工具卡大正文按需下发（`*Deferred` + `messageBody`，2026-09-26，详见 §4.218 与契约 225）

手机端此前收到的是**被投影砍过的**工具卡正文（输出尾截 4KB、命令中截 4KB、过程流截最近 120 条 + 各字段截断），长会话里点开一张卡只能读到半句。去截断（§4.218 §9）后正文全量随帧下发，另一个问题随之暴露：**首屏字节**。本机实测一条子代理密集会话（2986 条 / 28.83MB）的 `progress.transcript` 单项就 **18.49MB**，局域网整段加载直接被拖垮。

**为什么偏偏是局域网变慢**（用户报障「最近局域网打开对话不如之前快了」的真因）：局域网 RTT 恒低于 `fullLoadRttThreshold`（默认 200ms，§24），因而恒走**整段加载**分支 —— 该分支要**全部历史到齐才提交首屏**（这是刻意的零抖动设计），于是首屏时间 ∝ 会话**总投影字节**。高延迟链路走渐进式尾窗，反而先出画面。会话越大越慢（本机 442 个会话中位 0.84MB / p90 5.57MB / 最大 81MB），故只有长活跃会话可感 —— 与「最近才变慢、短会话无感」的主观描述吻合。桌面端走 IPC 拉原始消息、不经该投影，故桌面无此退化。

**收口口径 = 内容一律全文，只把「传输时机」挪到用户展开时。**

### 1. 投影侧（`src/main/remote/settingsProjection.ts`）

- 阈值 `REMOTE_BODY_INLINE_MAX = 4096`；判据 `shouldDeferBody(text, status)`：**仅终态**且超阈值才 defer（`pending` / `in_progress` 一律内联 —— 流式中的卡靠随帧正文直播，defer 会让「正在跑」的卡展开时看不到已产出的输出）。
- 标记字段：工具卡 `detailDeferred` / `commandDeferred`；子代理过程流 `eventsDeferred` / `tailDeferred` / `transcriptDeferred`（三个大数组各自独立判定 —— 实测它们不是同一个量级，只修 `detail` 会让子代理密集会话依旧慢）。
- **阈值判据只存在于主进程**：线上只传布尔标记，消费端永不感知该常量，故不存在「两端口径边界」。
- 条数不再二次收窄（旧 `TRANSCRIPT_REMOTE_MAX = 120` 已删）：上限由上游环形窗口单点承担。

### 2. 取回通道（`src/main/remote/rpcHandler.ts`）

- `session.messageBody { sessionId, messageId }` 与会话面守卫一致（含 sidechat 允许归档）。
- `race.messageBody { raceId, role, messageId }` **必须单独一条** —— 赛马角色会话带 `raceId`，被会话面守卫按 4004 拒（赛马会话不进 session 面是既有防线），而 `race.messages` 的投影同样带 `*Deferred` 标记；不提供这条通道就等于把泳道里的大正文变成不可达。信任边界与 `race.messages` 完全一致。
- 两者共用 `messageBodyOf`：按 id 找该条 `tool_call`，**恒回全文、永不截断**；handler 内不做 defer 判断（幂等 —— 客户端重复取回无副作用）。

### 3. 手机端消费（`mobile/src/`）

- `store/remoteStore.ts`：`messageBodies` 按 `sessionId:messageId` 缓存 + 在途去重；`loadMessageBody` / `loadRaceMessageBody` 失败返回 `false`（调用方一律容忍，卡保持折叠且可重试）。
- `components/sessionScope.ts`：`SessionIdContext`（卡组件拿不到 sessionId，用 context 比五层 prop drilling 聚焦；独立成文件避免 `TurnParts ⇄ SessionPage` 循环引用）+ `MessageBodyFetcherContext`（缺省走会话面通道，赛马泳道用 Provider 覆盖成 `race.messageBody`）。
- `components/TurnParts.tsx` 的 `useMessageBody`：**不预取** —— 任何无手势回填都会改变已渲染卡的高度，可能顶动正在阅读的视口；展开与放大走 **fetch-then-open**（未随帧时先取回、到位再开，抽屉内容一次性就位、无二次布局）。
- 展开性判据 `hasDetail` 必须把 `*Deferred` 标记算进去（否则带标记的卡展不开、正文不可达）；判据**不能只看「卡里有没有内容」** —— task 卡的 summary（`detail`）恒内联，若把它算作「已就位」，只 defer 了 transcript 的卡会直接展开成空的。
- **判据一律只看「未随帧的字段是否仍未到手」（`deferredMissing`），不看卡里有没有别的内联内容**：ShellCard 的**主导形态**恰是「命令短（内联）+ 输出超阈值（deferred）」—— 若 `onToggle` 写成 `open || cmd || out` 短路，这类卡会直接展开、只显示 `COMMAND` 段，**输出永远取不回**（无 spinner、无重试入口），是内容可见性回归。四处卡（ToolLine / ShellCard / EditCard / TaskCard）同此口径。
- **代理间消息卡（`SendMessage` / `ListAgents`）必须「先取回再人话化」**：`agentMessageDetail` 只读 `msg.detail`，defer 后恒 `undefined`；若直接取原始 JSON 当展开正文，展开区会从「动词 + 对象 + 明细」退化成人话化前的 JSON。修法是先合成 `rawDetail = msg.detail ?? body?.detail`，再喂给 `agentMessageDetail`，**末位仍保留 `?? rawDetail`** —— 既有契约「解析不出时原文照常进展开区（不吞原文）」不可丢（首版漏了这一位，被既有用例 `TurnParts.agentMessage.test.tsx` 当场抓住）。
- **取回中的加载反馈只替换既有固定尺寸槽位的内容**（ShellCard/ToolLine 的 12px chevron、TaskCard 卡头 24px 图标圈、放大按钮 13px 图标），不新增行或容器 —— 中继高 RTT 下否则表现为「点了没反应 → 突然展开」。

### 4. 验证

- `src/main/remote/rpcHandler.messageBody.test.ts`（7 例）：会话面取回、赛马面取回（含「角色会话被会话面 4004 拒、race 面可取回」的真守卫链路）、跨会话 / 跨角色越权拒绝、`message_not_found`。
- `mobile/src/components/TurnParts.deferredBody.test.tsx`（7 例）：标记驱动可展开、fetch-then-open、失败保持折叠可重试、**ShellCard 混合态（命令内联 + 输出 deferred）必须取回输出**、全部内联时不触发取回。
- 字节收益探针 `src/main/remote/_probeDeferBytes.test.ts`（真实会话数据、未设环境变量时跳过）：`b540fad4`（5900 条 / 80.19MB）源 → 新投影 **6.24MB（−92.2%）**、旧截断口径 9.15MB；`6a59f208`（2986 条 / 28.83MB）源 → **7.78MB（−73.0%）**、旧截断口径 16.53MB —— 即与去截断前的旧截断口径同量级，而不是把问题从「内联」搬到「标记」。
- **如实说明（往返次数未达规划值）**：规划时预测整段加载往返 ≤2 次，**实测 15 次**（`6a59f208` 为 10 次）。次数受既有「冷启动首拉 50 条 + 未超目标才翻倍」的自适应分页算法约束，即便每页远低于 4MiB 目标也要 15 次才覆盖 5900 条。真正被消除的是**每页字节**（80.19MB → 6.24MB），首屏时间随之回落；往返次数不是本次瓶颈，故探针判据钉「不劣化（≤20）」而非追求极小值。
- **可失败性自检**（契约 203）：把 ShellCard 判据改回 `cmd || out` 短路 → 恰为该混合态用例转红；把 `sessionMessageBody` 的 `raceId` 检查删掉 → 恰为赛马守卫用例转红；两处还原后全绿。
- 取回中的加载反馈只替换**既有固定尺寸槽位**的内容（chevron 12px / 卡头图标圈 24px / maximize 13px），不新增行或容器 —— 卡头几何零变化（用例以「卡头子元素数量不变」作结构性代理断言）。
- **待用户实测**：手机端真机展开长卡的首屏体感与取回延迟（本机只验证到投影字节与单测层面）。

## 41. 手机端日志系统与启动闪退取证（2026-09-27，详见契约 224 与 docs/logging.md §9）

用户反馈「手机端有时候打开 PWA 立刻闪退，要点很多次才能进来」。此前手机端**零留痕**（`main.tsx` 只 `console.error`，全仓无 bootCount/lastError），这类问题只能靠反推。

### 1. 真机证据（解析 15 天 `main-*.jsonl` 归因）

| 指标 | 数值 |
|---|---|
| 冷启动连接（距上次断开 >60s） | 827 |
| **冷启动即闪退**（socket <1500ms 内断开且**从未完成 auth**） | **102 次 = 12.3%** |
| 正常连接 connect→auth 延迟 | p50 61ms / p90 334ms / p99 1451ms |
| 闪退 socket 存活时长 | 0–1391ms，**全部 < 正常 p99** |

- 已排除：中继主动关闭（`relay.js` 只在收到 close 后才发 peerGone）、桌面腿抖动（±3s 窗口核对无抖动）。
- 桌面**确实会**主动关未认证连接（15 天 8 次：`unauth conn timeout` 6 + `too many auth failures` 2），占未认证断连 5.9%，归因时不可排除。
- 最可能形态：**新页面启动后在建连/认证窗口内被销毁** —— 20 例实测「新连接先建立并认证成功、旧连接在 2–704ms 后才消失」。
- **分析纪律（踩过的坑）**：`gone == null` 的连接不能当作「存活」（跨天分片 / peerGone 未落盘，实测占 4.3%）。曾据此误得「80 例双页面并存」，严格口径（伙伴有明确关闭时间且真重叠）复核后为 0 例。

### 2. 机制：本地同步面包屑 + 下次启动回传

闪退发生在 auth 之前，**实时上报来不及发出**，故：

- `mobile/index.html` 内联 `boot0` 探针（早于页面 JS）：记 `navType` / `activationStart` / sessionStorage 残留 / standalone 模式 —— 唯一能覆盖「死在模块加载前」的窗口。
- `mobile/src/log/bootTrace.ts`：每次 `mark()` **同步写 localStorage**，记里程碑与 `lastMarkAt`（相对启动的毫秒偏移）。renderer 被强杀不给回调机会，只有已落盘的偏移才是可信存活证据。
- 下次启动读回 → `classifyPrevBoot`（**纯逻辑放 `src/shared/bootTrace.ts`**，契约 24 双端共享）→ 真异常压入待上报缓冲 → 连接 ready 后经 `device.logs` 回传。
- 里程碑埋点：`boot`/`script`/`render`/`mount`/`hydrated`/`ws_open`/`auth_ok`/`ready`/`hidden`。

### 3. 分类判据（改判据前必读）

五档 + 置信度，**宁可标 `unknown` 也不误判**：`first` / `clean` / `crash` / `crash-suspect` / `reload-crash` / `backgrounded` / `unknown`。

- **主证据是 `lastMarkAt`，不是 sessionStorage**：Android WebAPK 是单实例 Activity，Activity 重建时 Chromium 保留同一 browsing context 的 sessionStorage，用它判「窗口被销毁」会**静默漏报**真闪退（最危险的失败模式）。
- 未配对（无 `ws_open` 里程碑）判 `clean`：配对页永远到不了 auth_ok，否则每次打开都被误报。
- `hiddenAt` 即最后一次写盘 → `backgrounded` 不报；但 `lastMarkAt` **远早于** `hiddenAt` 说明隐藏前就死了，是真闪退。

### 4. 桌面侧落盘（独立第三流）

- `src/main/log/logger.ts`：抽 `writeEntries(stream, entries)` 共享实现（遵守 `check-reuse.mjs` R1），新增 `writeMobileLogs` → `mobile-YYYY-MM-DD.jsonl`；**同步扩 `sweepOldShards` 白名单正则为 `^(main|renderer|mobile)-`**（漏改则手机日志永不清理且无任何报错）；文件头流清单注释同步。
- `src/main/remote/rpcHandler.ts`：新增 `device.logs`，形状校验后落盘；**设备/连接信息以桌面 `ctx` 为权威，不采信手机自报**；启动结论以 **warn 级** `mobile boot verdict` 记录（便于按 `outcome` 聚合统计闪退率）。
- 手机端 `mlog`（`mobile/src/log/logger.ts`）三条流量自保：仅 `warn`/`error` 上网络、`error` 冲刷带 500ms 门控（连发会撞桌面 `RATE_BURST=90` / `RATE_OVER_LIMIT_CLOSE=50` 把连接打死）、sink 未注册时 `flush()` 保留缓冲不清空（否则首屏日志被静默丢弃）。
- 上报去重：**仅在收到 `{ok:true}` 后**才 ack 清除；失败（含旧桌面 `-32601`）不重试、不外抛、不弹 toast，留到下次启动再试。

### 5. 有界性

单条记录 ≤4096 字符（与桌面 `DATA_MAX_CHARS` 同口径）；超长时**渐进降级**（丢 errors → 丢 marks → 瘦身版），**`lastMarkAt` 在任何降级档位都存活**。异常记录环形缓冲 8 条；marks ≤24；errors ≤5（message 200 / stack 300 字符）；单次上报 ≤50 条。

> 实测发现并修正：记录上限 2048 与「5 条错误明细（message 200 + 完整 stack 500）」在数值上不相容 —— 5 条满额错误 ≈2800 字符必然触发降级，**errors 永远留不下一条**。故上限提到 4096、stack 收到 300（完整调用链走 `mlog` 实时通道）。

### 6. 验证

- `src/shared/bootTrace.test.ts`（18 例）：分类矩阵穷举，含 `crash-suspect`（WebAPK 复用 context，核心锚点）、未配对判 `clean`、`backgrounded` 不报、`hiddenAt` 早于死亡判闪退、记录损坏降级。
- `mobile/src/log/bootTrace.test.ts`（12 例）+ `logger.test.ts`（6 例）：同步写盘、降级链保 `lastMarkAt`、去重 ack、三条流量自保锚点。
- `src/main/log/logger.test.ts`（6 例）：mobile 流落盘、**sweep 白名单含 mobile-（漏改回归锚点）**、脱敏与截断复用生效。
- `src/main/remote/rpcHandler.deviceLogs.test.ts`（8 例）：形状校验、超长截断、**手机伪造 deviceId 被桌面覆盖**、坏帧跳过不整批失败。
- **待用户真机实测**：等自然闪退一次后核对 verdict 与里程碑序列（本机只验证到单测与落盘链路层面）。

## 42. 缺失构建产物回落根治：hash 产物必须真 404 且不可缓存（2026-09-26）

用户报障「怎么 PWA 打开就闪退啊，网页端可以的」，追问「现在又好了。。。」。

### 1. 根因（功能设计遗漏 / 静态托管行为收口）

两处静态托管（VPS 的 Caddy、局域网中继 `relay.js` 的 `serveStatic`）都按「找不到文件就回落 `index.html`」规划 —— 这对 **SPA 虚拟路由**是对的，但**漏掉了「带内容 hash 的构建产物」这一类路径**，两类路径被同一套规则吞掉：

```
GET /assets/index-<hash>.js   →  200 OK
  Content-Type: text/html; charset=utf-8              ← 入口 HTML 顶替 JS 的位置
  Cache-Control: public, max-age=31536000, immutable   ← 且被缓存一年
```

三重放大：① ES module 被 MIME 校验直接拦下（`Failed to load module script`），**应用根本不启动**（白屏/闪退）；② `immutable` 让这份 HTML 被浏览器存一年，**此后无法自愈**（即便产物补齐、即便重启手机）；③ 命中条件极窄，表现为「偶发、过一会儿又好了」。

**触发窗口**：发版期旧 hash 已删、新 hash 未落盘 —— `deploy-lan.mjs` 是 `rm -rf` 后 `cpSync` 重建，Vite 打包也会先清空 `dist`；手机端恰好在这几秒内冷启动（WebAPK 冷启动会重新拉取全部资源）即中招。用户看到的「过一会儿又好了」正是产物补齐后新会话不再命中那条被缓存的 HTML。

### 2. 改法（两条腿 + 部署核验）

- **`relay.js`（局域网腿）**：缺失的**带扩展名**路径直接 `404` + `Cache-Control: no-store`，绝不回落入口页；只有**无扩展名**的路径才当作 SPA 虚拟路由回落。判定用 `path.extname(safePath) !== ''`，并把目标存在性抽成 `targetExists` 复用于后续 `isFallback` 分支。
- **Caddyfile 模板（`install.sh` / `deploy-standalone.sh`，VPS 腿）**：`/assets/*` 独立 `handle` 块内 `try_files {path} =404` 短路；错误响应经站点级 `handle_errors` 打 `no-store`（否则发版窗口期落下的 404 会被存住，产物补齐后仍拿旧 404 顶替）。
  - **指令序陷阱（实测踩坑）**：`try_files` 在 Caddy 指令序中**先于** `handle`。若把 `/assets/*` 块**嵌套**进含 `try_files` 的 `handle` 内，外层 SPA 回落会先命中，`=404` 永不生效（本机以真实 Caddy 二进制 `caddy adapt` 逐层核对路由树后确认）。两块必须**同级并列**。
  - `handle_errors` 必须置于**站点级**（Caddy 不允许嵌套在 `handle` 内）。
- **`deploy-all.mjs`**：补 Caddyfile **自动对账部署**（模板唯一真源 = `install.sh` 的 heredoc，解析后与线上 md5 比对，有差异才 `validate` → `install` → `systemctl reload`）。此前模板改了线上不部署 = 修复永远不生效（与 2026-09-24 中继本体「改了没部署」事故同型）。
- **双端部署核验**：`deploy-all.mjs`（VPS）与 `deploy-lan.mjs`（局域网）在收尾各加一条「入口 HTML 引用的 hash 产物可取且 MIME 正确」核验，把发版撕裂窗口暴露在部署日志里（拿到 `text/html` 即显式失败）。

### 3. 用户可见行为

- 发版窗口期内手机冷启动：拿到 **404**（浏览器按正常失败重试/报错），而不是**被缓存一年的白屏**；产物补齐后刷新即恢复，无需清缓存。
- 正常运行期完全无感：真实产物仍是 `200` + `immutable` + 预压缩（brotli），SPA 虚拟路由仍回落入口页。

### 4. 验证

- 新增 `src/main/remote/relayStaticFallback.test.ts`（6 例，**真起 relay 子进程发 HTTP**，非字符串匹配）：缺失 `.js` / `.css` 必须 404 且 `content-type` 非 HTML、缓存头含 `no-store`；真实产物仍 `200` + `immutable`；无扩展名 SPA 路由仍回落入口页；根路径/入口文件仍 `no-cache`；JSON 产物不误判为缺失。
- **契约 203 可失败性自检**：临时把 `relay.js` 还原为「无条件回落」旧行为 → 该 2 例（缺失 `.js` / `.css`）精确转红，还原即绿。
- **真实 Caddy 二进制端到端**：以 `caddy validate` + `caddy adapt` 校验两份渲染模板，并用真实实例做 A/B —— 修复前 `/assets/*-MISSING.js` 返回 `200 text/html + immutable`，修复后返回 `404 text/plain + no-store`；真实产物与 SPA 路由行为不变。
- **线上生效实测**：VPS 已 `reload`、局域网中继已重启；两腿缺失产物均 `404 text/plain`、真实产物均 `200` + 正确 MIME。
- 既有 `relayPayloadLimit.test.ts`（2 例）与 `lanRelayReclaim.test.ts`（7 例）保持全绿。

### 5. 诚实边界（记录在案）

- `deploy-lan.mjs` 的 `cpSync` 重建窗口本身**未消除**（改临时目录 + 原子替换会扩大改动面），本次只做「把它暴露出来」——核验会在撕裂时显式报错。
- 静态托管对**无扩展名**路径仍回落入口页，故形如 `/assets/foo`（无扩展名）的缺失路径仍会拿到 HTML；真实产物恒带 `.js` / `.css` 扩展名，不构成实际风险。

> [← 返回总览](../index.md)

### 7. 真机实测：首个判据 bug 与修正（2026-09-28）

日志系统部署后用户即反馈「刚刚 PWA 闪退点了好几次才进来」。查当日日志，**闪退确实被记录到了，但一条 verdict 都没上报**（`boots: 0`）—— 判据有真 bug。

**证据链**：
- 当日 `mobile nav trace` 14 条（SW 侧导航取证工作正常），`client connected` 127 条。
- 逐条比对发现 **3 条孤儿导航**：SW 记录到页面导航，但之后**从未出现任何 WebSocket 连接**（如 10:37:34 / 10:39:13 / 10:41:07）。
- 21:08 那次：旧连接断开 → 21:08:23 SW 记录导航 → **直到 21:10:24 才出现下一个 client connected**，中间近 2 分钟零连接 —— 正是用户描述的「点好几次才进来」。

**根因**：分类判据第 4 条写的是「无 `ws_open` 里程碑 → `clean`」，本意是挡配对页假阳性，但它把**最常见的闪退形态（死在 `ws_open` 之前）一起吞了** —— 页面起来了、准备连、但连接根本没建起来，此时只有 `boot:mark`、没有 `ws_open`，于是被判成「从未打算连接」的正常态。

**修正**：新增 `connect_intent` 里程碑（由 `RpcClient.connect()` 在**建连前**打点），判据改为「无 `connect_intent` → `clean`」。这样能区分：
- 从未打算连（配对页，正常）→ `clean`
- 打算连但连接没建起来（**真闪退**）→ `crash` ✓
- 连上了但没到 auth（真闪退）→ `crash` ✓

`slimBootRecord`（配额降级形态）同步改为保住 `connect_intent` —— 否则降级后会把真闪退重新判成 clean，又变回静默漏报。

**新增回归锚点**（3 例）：
- `classifyPrevBoot`：有 `connect_intent` 无 `ws_open` → `crash`（核心锚点）
- 采集层：只 mark 到 `connect_intent` 就"死掉" → 进待上报缓冲且 `outcome === 'crash'`
- 默认测试夹具补 `connect_intent`（否则所有 crash 用例会静默变成 clean）

**同时观察到的第二个缺口**：SW 导航取证的 `aliveClients` 至今全为 0。这**不能**作为「没有新旧页面并存」的结论 —— 该字段是 SW 内 `clients.matchAll()` 在**导航请求到达时**的计数，而按定义此时新 client 尚未注册、旧 client 若已销毁也为 0，故 0 是预期值而非证据。要证实「新页面顶旧页面」需要改在**导航之后**（如 SW 的 `activate` 或页面侧启动时）再取一次计数，本次未做。

### 8. 真机实测第二轮：三个判据漏洞与「无痕闪退」（2026-09-30）

用户再次反馈「刚才闪退好几次」。查日志：当日 `mobile nav trace` 10 条、**`mobile boot verdict` 仍为 0**。逐层排查后修掉**三个**判据漏洞，其中一个揭示了此前完全没看到的闪退形态。

**漏洞 A：存活性判据用错了刻度基准**
原判据「`lastMarkAt < 600ms` 才算崩溃」的 600ms 是按 **socket 存活**标定的（正常 connect→auth p50 仅 61ms），但 `lastMarkAt` 是**从页面起点算**的 —— 含 1.35MB 入口 bundle 的解析与执行。实测「导航→建连」要 **2.2–7.5s**，即**正常启动本身就超过 600ms**；闪退记录的 `lastMarkAt` 因而落进「活得够长」档判 `unknown`，一条都报不出来。
→ 改为**里程碑驱动**：只要停在启动关键路径上（未到 `ready`）即为异常。刻度基准错了，放大阈值只是挪边界，仍会随 bundle 体积漂移。

**漏洞 B：死在页面 JS 之前的启动零留痕**
`index.html` 内联探针原来**覆盖式**写单条 `cs_mobile_boot0`；而 `startBoot()` 要等模块图执行到才跑。若某次启动死在 **bundle 解析/执行阶段**，`startBoot` 从未执行 → `CUR_KEY` 里躺的还是更早那次成功启动的记录（已到 ready → `unknown` 不报），那次崩溃**完全没有痕迹**。
→ 探针改为**追加**到导航链 `cs_mobile_navs`；`startBoot()` 发现链尾之前还有条目即知「中间那次没跑到这里」，合成崩溃记录上报。这是「打开就闪退」最极端也最隐蔽的形态，此前一直在观测盲区里。

**漏洞 C：「曾可用」被等同于「正常结束」**
原判据「`reachedAuthOk → clean`」假设「曾可用 ⇒ 用户自己关的」。但真机连接时长分布显示**成串的「认证成功后只活 3–6 秒然后无痕消失」**：

```
09:03:26 存活4.0s   09:03:59 存活3.8s
09:04:22 存活3.5s   09:05:47 存活3.6s   ← 2.5 分钟内四次
09:50:17 存活5.0s   10:16:51 存活5.7s
```

用户视角就是「打开了、能用一下、然后自己没了」—— **正是用户报的闪退，却被原判据整个放过**。
→ 区分依据改为**是否进过后台**：进过后台（`hiddenAt` 有值）= 用户主动切走后被系统回收（正常）；从未进后台就无痕消失 = 前台被杀（`crash-suspect`）。

**同时修正的两处工程缺陷**：
- `pushHistory` 缺 `bootId` 去重 —— 崩溃后 `CUR_KEY` 仍留着未到 ready 的记录，每次启动都会重新分类它，导致同一次闪退被反复入列、反复上报。
- `slimBootRecord`（配额降级）必须保住 `ended` / `hiddenAt` / `connectIntent` 三个判据字段，否则降级后记录被误分类（已补断言锁住）。

**新增回归锚点**（共 6 例）：死在模块加载前的合成记录被抓到、导航链只留本次、曾可用但无痕消失判 `crash-suspect`、曾可用+进后台判 `backgrounded`、降级链三字段保真、bootId 去重。

**仍未解释**：当日 10 条 nav 全部在 0.9–5.5s 内建连（无孤儿导航），故「闪退」不是「连不上」，而是上面漏洞 C 那种「连上后很快无痕消失」。其**上游成因**（谁杀了页面）仍需下一轮真机的 `crash-suspect` verdict + 里程碑序列来定位。

### 9. 独立对抗审核与修复（2026-09-30）

按仓库约定派**独立子代理**做对口审核（`impl-reviewer` 因模型配额 403 起不来，按既有处置换 `reviewer` 角色）。审核覆盖判据完备性、数据流完整性、契约 224 一致性、测试盲区、边界自保五方面，共提出 **1 阻断 + 6 主要 + 5 次要 + 3 提示**。逐条**复跑验证**后确认并修复主要项。

**B1（阻断）导航链饱和后静默漏报**
`NAVS_MAX = 8` 是**死常量**（只在声明处出现），`index.html` 硬编码 `8`，消费端只 `slice(0,-1)` 取一条。真机连续 8 次「打开即白屏」时链被 `slice(-8)` 钉死，中间 6 次崩溃**永远不在评估范围内** —— 而「打开就闪退」恰恰最容易连续触发到饱和。
→ 常量上移 `src/shared/bootTrace.ts` 两端共享；消费端改为**逐个取证链内全部非链尾条目**，并加 `chainSaturated` 标记；补「链满 8 条仍抓到 7 条」锚点。

**M1（主要）降级链中段清空 marks，把真闪退降级成 clean**
`writeRecord` 的降级顺序是「完整 → 去 errors → **清空 marks** → 瘦身版」。中段 `{...rec, marks:{}}` 清掉 marks 后，分类判据（靠 `marks[connect_intent]`）会把「打算连但没连上」判成 `clean` **静默漏报**。文档声称「降级不得改变语义」，而实际链的中段违反。
→ `slimBootRecord`（保住 connectIntent/hiddenAt/ended）提到清空 marks **之前**；补降级链锚点。

**M2/M3/M4（主要）导航类型取错对象、bfcache 未参与判据**
- 分类用的是**本次** `boot0.navType`，而判的是**上一条**记录——F5 重载后崩溃会被误判 `crash` 而非 `reload-crash`。
- `activationStart > 0`（bfcache/prerender 恢复）全程未参与判据：恢复时秒崩会被并入「冷启动闪退」污染统计；且恢复记录常带 `reachedAuthOk`，若让「曾可用」分支先跑会误报 `crash-suspect`。
→ 新增 `activationStart > 0 → unknown` 分支，**排在所有异常判据之前**；合成记录跳过恢复条目。

**M5（主要）ack 不校验桌面实际接收**
桌面 `deviceLogs` 对坏帧 `continue` 丢弃后仍返回 `{ok:true}`，手机端据此无条件清库 → 被丢弃的那几条**永久丢失**。
→ 桌面回包带 `accepted`（实际落盘的 bootId 列表）；手机端只 ack 交集，旧桌面无该字段时保守清空整批。

**M6（主要）pushHistory 无降级，配额满后取证静默停摆**
`pushHistory` 直接 `setItem`，配额满时抛错被 `catch{}` 吞掉，此后每条标记都写不进且无任何信号。
→ 逐级裁剪（保最新优先）直到写得进为止。

**审核的「已核对未发现缺陷」项**：判定顺序互不遮蔽、`slimBootRecord` 的 connectIntent 守卫、`pushHistory` 的 bootId 去重、take/ack 的「未 ack 不清」契约、流量自保口径、`pagehide` 的 `persisted + reachedReady` 双条件、`formatBootVerdict` 有界性、SW 导航链 schema 对齐。

**S1–S5（次要）与提示项**：`hiddenAt` 容差窗口的双向误判（已在测试中锁住现状语义，标注为已知取舍）、`slimBootRecord` 丢 `navType`/`activationStart`、合成记录用数值哨兵、`gapMs` 定义未消费 —— 均为可接受取舍或已记录，未在本次处理。

**验证**：`src/shared/bootTrace.test.ts` 增至 **26 例**（新增 bfcache、`hiddenAt` 边界、back_forward、降级清空 marks 四组），采集层 **20 例**（新增饱和逐个取证、降级链保真），总计 **68 例**相关测试全绿；typecheck 我的文件零错误（修掉 2 个本轮引入的类型错）。

### 10. 真机数据揭示真因：闪退 100% 死在页面 JS 之前（2026-10-01）

修复判据后**取证链路打通**：9-30 上报 10 条、10-01 上报 11 条 verdict（此前两轮均为 0）。数据给出决定性结论。

**核心发现：21/21 条 verdict 的 `lastMark` 全是 `boot0`、`lastMarkAt=0`、`authOk=false`。**
`boot0` 是 `index.html` 内联探针写的（早于任何模块），`lastMarkAt=0` 说明 `startBoot()` **从未执行** —— 浏览器拿到了 HTML、探针跑了，但**页面 JS（1.35MB bundle）根本没执行起来**。这是「打开就闪退」最极端的形态，也是前两轮一条都报不出来的原因（当时所有判据都建立在「startBoot 至少跑过」的假设上）。

**用户「点好几次」被直接测量到**（14:20 那次）：
```
14:20:31  导航 → 闪退（118 秒后才连上）
14:20:58  导航 → 闪退（91 秒后）
14:21:38  导航 → 闪退（51 秒后）
14:22:29  终于连接成功 ✓
```
今日 11 次导航：8 次成功、3 次闪退。verdict 与 nav 严格一一对应，14:22:29 那次成功启动**未被误报**（判据零假阳性）。

**形态分布**：`navigate` 11 / `reload` 5 / `back_forward` 5；全部目标为 `#home` 或会话页（**无路由偏向**，说明是启动过程本身的问题）。

#### 沿链路排查（本轮）

**① 补 `buildAt`（观测缺口）** —— 合成记录原来不带构建版本，无法判断「闪退是否只发生在某个版本」。内联探针同步执行期拿不到 `__BUILD_AT__`（它在 bundle 里），故改为**异步拉站点根 `version.json`（服务端 no-cache）回填**进 `boot0` 与导航链。回填失败静默，不影响任何判据。

**② 补 SW 导航请求成败记录（关键观测盲区）** —— 这条链路上**只有 SW 能看到现场**（页面侧连 `startBoot` 都没跑到）。SW 现在记录每次导航请求的状态码/耗时/失败原因（两次 fetch 各自），页面侧下次启动回传，桌面落成 `mobile nav result`（warn 级）。用于区分两种致命形态：
- HTML 就没拿到（网络/缓存/部署窗口）→ 页面白屏
- HTML 拿到了但后续 bundle 失败 → 模块加载失败

**③ 修中继静态服务的流错误静默挂起（真 bug）** —— `fs.createReadStream(sendFile).pipe(res)` **没有 error 监听**。文件读取中途出错（磁盘 I/O、**文件被并发删除/替换，正是发版窗口的场景**）时，流错误不传播到 `res`，连接**静默挂起不结束**：已写了 200 头 + `Content-Length` 却永远发不满。浏览器侧表现为**模块加载永久 pending**（不报错、不超时），页面 JS 永不执行 —— 与观测到的「死在 JS 之前」完全吻合。已改为显式 `res.destroy()`，让浏览器立刻感知失败并自行重试。

**已排除**：入口体积（br 后仅 287KB，预压缩副本齐备）、部署完整性（index.html 引用的 chunk 全部存在且与 dist 一致）、SW 拦截静态资源（SW 只处理 navigate/html/manifest/version.json，JS/CSS 直连浏览器缓存）。

**部署窗口相关性（部分）**：16:49 与 16:59 两次闪退紧贴 16:58 的部署时刻，但 06:30/11:27/14:20/19:02 都远离部署，故发版窗口只是**部分成因**。

**验证**：相关测试 **70 例全绿**（新增 `buildAt` 回填、SW 成败记录分类、navResult 与 nav trace 共存三组锚点）；typecheck 零错误。`relay.js` 的流错误修复需 `deploy:lan` 同步到局域网与 VPS。

## 43. 手机端长文字数限制移除与草稿持久化「整条跳过」（2026-10-01，详见 §4.308 与契约 308）

用户提请「移动端长文输入有最大字数限制？去掉」，并明确口径「超长的不存 localStorage 就好了」。移动端长文输入路径上原有两道**产品级**字数上限，失败形态均不可见：

**① 发送链路 200k 业务闸（`src/main/remote/rpcHandler.ts`）** —— `str()` 助手把 `session.send` / `goalSet` / `enqueue` / `steerQueued` 四方法入参文本统一卡在 `200_000`，超限抛 `-32602 text too long`；手机端 `doSend` 的 catch 只识别 `attachment` 关键字，用户看到的是笼统的「发送失败，请重试」。现改为 `MAX_SEND_TEXT_CHARS = 8 * 1024 * 1024`，**只保留传输层护栏**：真正的硬约束是 host ⇄ relay 单帧解压后 32MiB（`relay.js` 的 `MAX_PAYLOAD` ⇄ `relayLeg.ts` 的 `maxPayload`，同口径由 `relayPayloadLimit.test.ts` 守），越过会被 ws 以 1009 断开，故必须留一道远高于人工输入的护栏并给明确报错。**口径要点**：护栏计的是 UTF-16 码元而帧上限计字节，全中文 3 字节/码元 → 8M 字符 ≈ 24MiB，加附件 ≤5MB 仍在 32MiB 内。`race.create` 的 50k 提取为 `RACE_PROMPT_MAX_CHARS` 具名常量（值不变，扇出 6 角色会话故有意保留）；`remoteService.handleQueueConsumed` 的队列回传投影同用该常量兜底，不再把已收下的长消息截成半截回显。

**② 草稿持久化 20k 静默截断（`mobile/src/store/remoteStore.ts`）** —— persist `partialize` 原对每条草稿执行 `slice(0, 20_000)`，只在写 localStorage 时截断（内存仍全量），重载后草稿只剩半截且无提示。现改为「**只决定存不存，绝不裁剪内容**」：超限草稿整条跳过持久化（`DRAFT_PERSIST_MAX_CHARS = 200_000`），内存草稿不受影响。

**③ 超时纳入文本体积（`mobile/src/services/images.ts`）** —— 放开限制暴露的回归：`sendTimeoutMs` 原只按附件缩放，纯文本固定 15s，100 万字符中文 ≈3MB 在 1Mbps 下需 ≈24s → 慢链路确定性超时 → 本机队列兜底 → 补发又整帧重传的循环。修为文本（按 1Mbps 线性，短消息取整为 0 不改既有语义）与附件一并计入，6 个调用点全部传入文本。

**验证**：新建 `rpcHandler.sendTextLimit.test.ts`（4/4）+ 扩展 `remoteStore.drafts.test.ts`（+1）与 `images.test.ts`（+4）共 15/15 全绿，均做可失败性反例自检；回归 58 文件 / 413 例通过；`npm run typecheck` 三配置零错误。经 `impl-reviewer` 两轮审核（首轮揪出超时回归，第二轮可交付）。

### 11. 收窄到「HTML 到了、bundle 没执行」+ 补资源加载取证（2026-10-02）

**新证据（10-02 三次闪退，跨两个版本稳定复现）**：

| 时间 | buildAt | outcome | lastMark |
|---|---|---|---|
| 06:45 | `10-01T13:15`（本次部署） | crash | boot0 |
| 07:02 | `10-01T22:42`（并发会话部署） | crash | boot0 |
| 08:37 | `10-01T22:42` | crash | boot0 |

**跨版本稳定复现 ⇒ 与版本无关。**

**关键推断：导航请求本身是成功的。** SW 在同一次导航（`at` 完全相同）写了**两条**记录：
```
① { alive: 0,  url: 'https://.../#home' }          ← 导航记录
② { alive: null, url: '' }                          ← navResult（成败记录）
```
第二条的**存在本身**即是证据：SW 代码里只有 `fetch` **成功返回**（拿到 response）才走这个分支；两次都失败会写 `failed:true`。故 **HTML 拿到了**。

于是失败点被夹在中间：**HTML 已到 → bundle 未执行**（`boot0` 探针跑了、`startBoot` 从未执行）。这排除了网络层、SW 拦截、部署问题。

**补上最后的观测盲区：静态资源加载取证。**
SW 此前只拦导航、**不拦静态资源**，而 bundle 的成败恰恰在这条链路上没有任何观测。现在 SW 对 `assets/*` 做**纯透传 + 记录**（不改写响应、不加缓存，失败也不兜底）：
- 记录每个 `.js`/`.css` 的状态码、耗时、成功/失败
- 失败时记错误原因（如 `net::ERR_TIMED_OUT`）
- 页面侧下次启动回传，桌面落成 `mobile asset result`（warn 级）

这直接区分两种可能：**A. bundle 下载失败**（网络/缓存/中继）vs **B. 下载成功但解析/执行失败**（内存不足、OOM 被杀）。

**容量上限同步提高**（`assetResult` 使记录量翻数倍，原上限会把关键记录挤掉）：
SW `DIAG_MAX` 32→96、手机端 `NAV_TRAIL_MAX` 16→48、桌面端 `MAX_DEVICE_NAV_ENTRIES` 8→48。

**同时发现并修正的部署认知错误（重要）**：运行中的桌面是 **`dist/win-unpacked` 打包版**（`app.asar` 时间戳 10-01 13:43），**不是 dev 版**。我此前所有 `rpcHandler.ts` 改动（`navResult`/`assetResult` 分支）**都不在运行进程中** —— 这正是 `mobile nav result: 0` 的真正原因。用二进制 grep 交叉核对（含已知在版符号作对照）确证：
```
mobile boot verdict: 1（已在版）   mobile nav trace: 1（已在版）
mobile nav result:   0（未在版）   mobile asset result: 0（未在版）
```
⇒ **`deploy:all` 只部署 PWA 产物与 relay.js，不会重新打包 Electron 应用**；改主进程代码后必须重新打包（`pack:dir`）或改跑 dev 版，否则改动不生效。

**验证**：相关测试 **65 例全绿**（新增 `assetResult` 分类与容量上限两组锚点）；typecheck 零错误。

## 44. 手机端顶栏「执行中」胶囊改显执行时长（2026-10-06，功能设计遗漏补齐，契约 44）

**用户诉求**：「手机端也想把执行中的时长显示出来，但右上角已经很拥挤了。可以不显示『执行中』替换成执行时长？」

**判据（功能设计遗漏）**：桌面 `ChatView` 的 Heartbeat 早就有「执行中 · 12s」的本轮计时（渲染层 `chatStore.ui[sessionId].turnStartedAt`），而手机端顶栏 busy 胶囊从落地起只有 `派发中 / 排队中 / 启动中 / 执行中` 四个**词**、没有任何时长位 —— 端口的「状态词表」补齐了，计时的**数据通路**从未规划。

### 44.1 时钟真源必须在主进程（契约 44 的直接推论）

跨端**严禁裸减对方时钟**（双端不保证 NTP 对齐，`Date.now() - 桌面起点` 会产生负数或越界时长）。故主进程 `SessionManager` 新增回合起点台账 `turnClockStartedAt`（wall clock 毫秒，**进程内瞬态不落盘**：回合是进程内概念，落盘只会留下陈旧起点；也**不复用** `inFlightTurn` 兜底记账台账 —— 后者按 `turnId > 0` 过滤，而「无回合」哨兵与 dispatching 窗口在胶囊上同样要计时），只经 `turnElapsedFor()` 下发**已流逝毫秒**这一个对表基准。

### 44.2 盖章与收表四点（与桌面渲染层 `chatStore.stampTurnStart` 同语义）

- **开表**：`dispatchingBegin`（投递在途即计时，用户发出后立刻能看到秒在走）+ `session.status → running/awaiting`（覆盖 goal 续跑 / background 等**没有 dispatching 标记**的引擎自发回合）。
- **收表**：`session.status → idle/error/closed` + `turn.ended`（**不可省** —— `stopReason=background` 的挂起收尾刻意不落 idle，只有它能把胶囊停住）+ `dispatchingEnd` 而引擎未回运行态（启动失败窗口不留永久时长）+ 会话删除 / `disposeAll` 清表。
- **已忙碌不重盖**（硬约束）：steer / 排队续发 / 工具续跑都会重发 `turn.started`，一重盖时长就永远从 0 起。

### 44.3 投影走 `SessionRuntimeView.turnElapsedMs`（每次现算，不喂缓存）

与 `bg` / `shadowRefusal` / `tower` 同族：事件喂值 + 冷启动补拉。但**它是时钟差值，缓存下来就是发帧那一刻的化石**，故 `buildRuntimeView` 现算；`session.status` / `session.dispatching` / `turn.ended` 三个开表收表点都重推 `session.runtime`（`undefined` 也推 —— `undefined` 本身就是「收表」信号），否则手机端要等下一次无关推送才看到时长开始走或停下。取用走可选调用 `deps.sessions.turnElapsedFor?.()`（与 `towerSnapshotFor` 同因：单测 stub deps 只实现用到的子集）。手机端另有两条既有补拉通道天然覆盖：`SessionPage` 挂载 / 重连时 `session.getRuntime`（→ `buildRuntimeView`）与 ready 后无 runtime 的 2.5s 韧性补拉。

### 44.4 手机端渲染（`mobile/src/pages/SessionPage.tsx` 新增 `TurnElapsedLabel`）

- **锚点 = 收帧那一刻**的 `elapsedMs`；显示值 = `elapsedMs + (本地 now − 收帧时刻)`，每秒重渲染。
- **渲染期重锚**（React 官方「派生 state」模式）：`elapsedMs` 变化 = 新帧 = 重新对表，外推误差不累积。
- 表款复用桌面同款 `fmtTurnElapsed`（**上移 `@shared/format`** 作双端单一真源，桌面 `ChatView` 改为 import，行为零变化）。
- **锚点缺失（旧桌面 / 引擎未回状态 / 无活跃回合）回落原「执行中」文字** —— 宁可显示语义、绝不显示可能失真的数字。
- **阶段文字优先**：派发中/排队中/启动中各有自己的文字，不被时长顶掉；胶囊 `aria-label` / `title` 恒为阶段词（视觉位可能被数字占用，无障碍名不受影响）。

### 44.5 验证

主进程计时台账 `SessionManager.turnClock.test.ts` **9 例**（含「已忙碌不重盖」「background 收尾收表」「投递窗口不留永久时长」「删除清表」）+ 远程投影 `remoteService.turnElapsed.test.ts` **6 例**（含「现算非化石」「三个开表收表点重推」「无该能力不抛错」）+ 手机端渲染 `SessionPage.turnElapsed.test.tsx` **5 例**（含 fake timers 验证每秒外推与新帧重新对表、阶段文字优先）+ `format.test.ts` 表款 12 组，**47 例全绿**；`npm run typecheck`（Node / Web / Mobile 三配置）在本改动面零错误，`hooks-guard` / `check-reuse` / `ui-guard` / `agents-md` / `notes-guard` 全过。

**待用户实测**：手机端连桌面起一个长回合 → 顶栏右侧应显示 `12s`、满分钟 `1m05s` 递增且**不再**出现「执行中」文字；回合结束胶囊消失；旧版桌面（无 `turnElapsedMs`）回落「执行中」。

### 44.6 乱序补投与重连窗口收口（2026-10-06 真机报障「连上后时间跳变」）

用户报障：「手机端连接中和重连失败，右上角都在走时间。连上后时间就跳变。是不是因为网络问题，手机端不适合显示时间？做不到精准同步？」

**先答「能不能准」**：显示值 = 最近一次收到的**已流逝毫秒** + 本地外推（契约 44 禁止裸减对方时钟）。误差只有两项：①锚点**传输延迟**（局域网亚秒级、公网百毫秒级）②本地晶振**频率漂移**（ppm 级，跑一小时也差不到一秒）。**精度是够的**，跳变不是「同步做不到」，是**旧锚点被当成新锚点用**。

**根因（功能设计遗漏：跨端链路按「有序送达」规划，未按「乱序可达」规划）**：断线窗口里排队的 `session.runtime` 帧会在重连后**补投**，而消费侧原先「任何新帧都重新对表」—— 一个**更早**的锚点落到已跑很久的画面上就是**时间倒流**；且重连补拉与在途推送**并发**到达，两者先后无序。

**改法**：
- **回合身份 `turnClockId`（`src/main/engine/SessionManager.ts`）** —— 盖章时取号（`randomUUID`），与 `turnElapsedMs` **同一次采样**配对下发（`remoteService.buildRuntimeView` 内一次取值，防跨回合错配）。
- **消费侧单调守卫（`SessionPage.tsx` 的 `TurnElapsedLabel`）** —— 同一 id：只接受**更大**的锚点（迟到旧帧整帧忽略、不重锚，防外推基准被拽回过去）；id 变化 = 换回合，允许回表到小值。
- **主进程兜底单调台账（`turnClockShownMs`）** —— 同一回合内后取的值永不小于先取（即使某条路径漏了 clear 导致起点被重盖，已上屏的时长也不倒退）；随回合开表重置。
- **未连接降级观感** —— `connState !== 'ready'` 时时长转 `opacity-60`：数字仍在走，但视觉明示「未与主进程对账，这是本端外推」。

**仍会「跳」的一种情形（正确行为，不修）**：断线期间**回合才开始**（或本地锚点属上一回合、主进程已收表），重连后首次拿到真实锚点 → 从「执行中」或小值跳到真实值。这是**第一次对表**，不是倒流；`turnClockId` 变化正是允许这次回表的通道。

**验证**：三套件 **26 例全绿** —— `SessionManager.turnClock.test.ts` **11 例**（新增「同一回合只前进不后退」「回合身份：开表即取号、换回合换号且回表到起跑附近」）+ `remoteService.turnElapsed.test.ts` **7 例**（新增「时长与回合身份成对下发」）+ `SessionPage.turnElapsed.test.tsx` **8 例**（新增「乱序补投的旧帧不倒流且前向帧照常对表」「换回合允许回表」「未连接降级观感」）。**契约 203 可失败性自检**：把消费侧单调守卫退回「任何新帧都重锚」→ 乱序回归例**精准转红**，还原后复绿；`npm run typecheck`（Node / Web / Mobile）在本改动面零错误。

**⚠ 本节代码的存续曾被并发会话破坏（2026-10-06 实测）**：提交后另一会话以**陈旧基线**整份重写 `mobile/src/pages/SessionPage.tsx`，把 `TurnElapsedLabel` 连同胶囊一起覆盖（主进程与投影侧代码却还在，形成「半截功能」）。故核对本节与源码一致性时**必须比对 `git show HEAD:<file>` 而非只看工作区**，并按 [process.md](../../agents/process.md) 契约 359（并发会话陈旧基线整文件覆盖防护与提交隔离）的归因与重建流程处置。

## 45. 启动取证「幻觉崩溃」根治：导航链消费后必须整链清空（2026-10-07）

上一轮补齐 `hbStopped` 心跳终止成因后，真机数据反而暴露了一个**更严重的问题：判据在系统性造假**。

### 症状：21 条 verdict 里 19 条自证为幻觉

10-06 共上报 27 条 `mobile boot verdict`（去重后 21 个 bootId）。把它们与心跳证据对账，出现两类**自相矛盾**：

| 矛盾 | 实例 |
|---|---|
| `hbStopped=unload`（走过 `pagehide` = 正常卸载）却判 `outcome=crash` | 11 条 |
| 判「死在 JS 执行前」，但心跳显示页面活了 **2 分钟 ~ 3.2 小时** | `hb=20775 / hbAt=11585431ms` |

**决定性反证**：解码 `bootId`（`boot0-<at36>`）得到导航时刻，与连接记录对账 —— 21 条里 **19 条在存活期内成功建连过**（多数在 +1.1s，即页面起来后 1 秒就认证成功）。**建连 ⇒ bundle 执行过 ⇒ `startBoot` 跑过 ⇒ 不可能「死在 JS 执行前」**。

### 根因：消费后「只保留链尾」，而链尾恰是本次成功页面

`startBoot()` 消费导航链后写回 `[navs[navs.length - 1]]`。但**链尾就是本次导航**——本函数正在执行，说明这次页面**成功**了。于是：

```
页面 A 加载 → 探针 append A → 链=[A] → startBoot 处理 slice(0,-1)=[] → 写回 [A]
   ↑ A 是成功页面（它正在执行 startBoot）
页面 B 加载 → 探针 append B → 链=[A,B] → startBoot 处理 slice(0,-1)=[A]
   ↑ A 被判「从未跑到 startBoot」→ 合成崩溃 ✗ 幻觉
```

**每次成功导航都把【上一个成功页面】报成崩溃**，稳态下 100% 假阳性。且因为这条「成功页面」的记录永不消失，后续每次启动都会重新发现它 → 同一 `bootId` 被**重复上报 4 次**（11:36/11:37/11:38/11:40 实测）。

**修正**：本链语义是「尚未被 startBoot 认领的导航」，**认领即清空**（`writeJson(NAVS_KEY, [])`）。`startBoot` 跑到就说明本次导航成功；链里剩下的（若有）才是真正没跑到这里的失败品。

> 这解释了前几轮所有「闪退 100% 死在 JS 执行前」的结论为何无法解释任何真实现象 —— 那些 verdict 根本不是崩溃，是成功页面被误标。

### 教训：判据的「自证」能力比灵敏度更重要

这套取证系统的每一层（`boot0` 探针 / 心跳 / `hbStopped` / 死因假说）都在按设计工作，唯独**分类入口**把一个恒真的条件当成了异常判据。新增的 `hbStopped` 心跳成了照妖镜：它给出的「页面活了 3 小时」与「死在 JS 前」在物理上不相容，幻觉才暴露。

**回归锚点**（新增 1 例，并已按契约 203 做「能红」自检：把实现改回旧逻辑后该锚点精确变红 `expected 1 to be +0`）：

- 连续两次「探针追加 → startBoot 正常跑」的完整启动，必须**零上报**（旧逻辑下会产出 1 条幻觉崩溃）。

**验证**：相关测试 **75 例全绿**（mobile/src/log + shared/bootTrace + rpcHandler.deviceLogs），typecheck 零错误，`scope:check` 通过。

**待用户部署实测** —— 部署后预期 `mobile boot verdict` 数量**大幅下降**（真实闪退率远低于此前的 21 条/天）；若仍有上报，其 `heartbeatAt` 应显著短于此前那些 2 分钟~3 小时的伪样本。

## 46. 远程子系统容错启动与降级 IPC（2026-10-21，P2 收尾）

### 1. 背景与判据

用户要求按架构方案实施 P2（跨端投影逻辑剥离），强调高内聚低耦合、后续 AI 开发不互相踩坏。实地探测证伪原方案三项断言：

- 移动端 queues/drafts 持久化是契约 20/308 的硬要求（独立 PWA 杀后台三层冗余 + 超长草稿只决定存不存），不能删；
- `remoteStore.ts` 实测 2,362 行，压到 <800 必须拆 action 族，破坏 110 个直接 `setState/getState` 的测试；
- 通用 RPC 门面会吞掉 ack / null 保真 / -32601 回退 / 自定义超时等异质失败语义。

故本轮改为「职责解耦、行为零变化」的裁剪版，并补上桌面远程装配失败的容错缺口。属**功能设计遗漏补齐**：原启动链把远程装配当成必成功步骤，一次同步异常就会中断 `whenReady` 回调，导致应用进程活着但没有窗口。

### 2. 桌面容错启动（`src/main/remote/index.ts` / `src/main/index.ts`）

- 新增 `initRemoteSafely(deps, onError)`：`RemoteService` 构造 / `LanRelayService` 构造 / `setLanRelay` / `lanRelay.sync()` 任一阶段失败都不向启动链抛出，失败返回 `undefined`。
- LanRelay 阶段失败先 `dispose()` 已构造的 service；`RemoteService` 构造中途失败没有实例可 dispose，幂等清 `terminal tap`，其余 cron/deviceMonitor/powerMonitor/hub 订阅为有界泄漏（注释如实声明，不宣称干净隔离）。
- `onError` 自身抛错被吞掉并记录；`initRemoteService` 保留「失败即抛」的严格语义。
- `src/main/index.ts` 改用 `initRemoteSafely`：失败只 `log.error('remote.init')`，仅在 `settings.remote.enabled` 时向通知中心发一条 error；两处 `remote!` 改 `remote?.`；`registerRemoteIpc` 与 `remote.start()` 各自 try/catch；窗口/托盘/核心 IPC/定时任务无条件继续。

### 3. 降级 IPC（`src/main/remote/remoteIpc.ts`）

- `registerRemoteIpc(service: RemoteService | undefined)`：13 个通道全部注册，避免设置页出现 `No handler registered` / 永久 BrandSpinner。
- service 缺失时读通道返回形状合法的 `RemoteStatusView`：`enabled:false`、`connected:false`、`relays:[]`、`lastError:'remote unavailable'`；`screencastInput` 从 settings 同源派生但 `enabled` 强制 false（防口令控件假保存）。
- 8 个写通道明确抛 `remote unavailable`；2 个 send 通道 no-op；`remotePushList` 返回 `[]`。

### 4. 移动端纯件下沉（行为等价，无用户可见变化）

- `mobile/src/store/remotePersist.ts`：`PERSIST_KEY`、`DRAFT_PERSIST_MAX_CHARS=200_000`、`PersistedState`、`partializePersistedState`；10 键逐字保留，queues 剥 `imageDatas`、`imageCount=imageDatas?.length||imageCount`、drafts 200000/200001 整条跳过、delete+reinsert 键序、`slice(-10)`、draftFiles/locallyRead 全部不变。
- `mobile/src/services/remoteRpc.ts`：只读分页 helper（锚点校验 / total 严格相等 / -32601 回退 / 动态 `client.call`）；`client` 单例仍只在 `remoteStore.ts`。
- `remoteStore.ts` 删除旧实现并 re-export，公开导出名/签名不变；`handleEvent`、wiring、全部 action 与模块级守卫原址保留。

### 5. 验证与待实测

- `npm run typecheck` exit 0（node/web/mobile + 全门禁）；定向 17 文件 / 137 例全绿，修复后 4 文件 / 45 例全绿；契约 203 能红自检（去 `imageDatas` 剥离 / 去 `screencastInput.enabled:false` / `initRemoteSafely` 上抛均精准转红）；`scope:check` 本会话 10 文件零越界（108 项为其他会话在途改动）；opus 总审核 pass（0 blocker / 0 major / 0 minor，2 条建议）；按契约 417 未跑全量。
- **待用户实测**：模拟远程装配失败（损坏 hostSecret / 证书目录）后桌面正常出窗、通知中心一条 error、设置页显示「远程不可用」且无假成功；PWA 杀后台 / F5 后 queues/drafts/draftFiles/locallyRead 水合无回归；旧桌面 + 新手机长会话「加载更早消息」-32601 回退正常。

## 47. 手机端待审批幽灵卡收口：工具类审批卡寿命上界 + 快照对账 + 横幅可点（2026-10-28，功能设计遗漏收口）

> 用户报障：手机首页横幅显示「2 个操作等待授权审批」，点进去桌面中控台与双端对话里都没有卡，点横幅也没反应。

### 根因

- 桌面日志证实那两条是 **browser 工具审批**（`new_page` / `navigate_page`），均在 **120s** 无人应答后超时收尾（`BrowserService.APPROVAL_TIMEOUT_MS`）。`ApprovalTracker` 只靠 `permission.resolved` 事件删卡，而该推送落进手机断连 / 中继抖动窗口就丢了 → `approval.list` 持续返回早已超时的幽灵卡。
- 手机端 `remoteStore.approvals` 只有「推送 + 整轮 refreshAll 快照」两个更新源，没有自愈节拍；横幅标题「点击处理」当时是不可点的 `<span>`，只有行是按钮 → 「点了没反应」。
- 判据：**功能设计遗漏** —— 远程待审批投影未规划「推送丢失时的权威对账」，也未给有硬超时的工具类审批卡设寿命上界。

### 改法

- **工具卡寿命上界（`src/main/remote/approvalTracker.ts`）**：`list()` 先调 `pruneExpiredToolCards()`，淘汰 `origin` 为 `browser` / `computer` 且「创建 > `TOOL_APPROVAL_MAX_AGE_MS`（130s = 服务侧 120s 超时 + 10s 余量）」的卡；引擎侧审批（origin engine / 缺省）**永不按时间淘汰**（用户可能隔几小时才答）。边界只吃「超过」，恰好 130s 仍保留。
- **手机端快照对账（`mobile/src/store/remoteStore.ts`）**：新增 `reconcileApprovals()` —— `approval.list` 单飞（共用在途 Promise）、成功整表替换并返回快照；失败 / 断连 / 回包非数组一律返回 null 且保持现值（绝不把页面误刷成「无待审批」）。
- **低频对账（`mobile/src/App.tsx`）**：存在未决卡时每 15s 调一次 `reconcileApprovals()`（为 0 时零开销）。
- **横幅可点 + 先对账再导航（`mobile/src/pages/HomePage.tsx`）**：标题行改为按钮，与每行共用 `openApprovalTarget()`：先对账，卡仍在 → 导航到该会话；卡已失效 → 清掉横幅并提示 `approvalGone`（「该审批已处理或已超时，列表已刷新」）；对账失败（离线 / 限流）才退回本地缓存导航。
- i18n：`mobile/src/i18n/{zh,en,types}.ts` 增 `approvalGone`。

### 涉及文件

`src/main/remote/approvalTracker.ts` / `approvalTracker.test.ts` / `mobile/src/store/remoteStore.ts` / `remoteStore.approvalsReconcile.test.ts`（新）/ `mobile/src/App.tsx` / `mobile/src/pages/HomePage.tsx` / `HomePage.tab.test.tsx` / `mobile/src/i18n/{zh,en,types}.ts`

### 验证

- `npx vitest run src/main/remote/approvalTracker.test.ts mobile/src/store/remoteStore.approvalsReconcile.test.ts mobile/src/pages/HomePage.tab.test.tsx` → 14 例全绿（含 130s 边界、引擎卡不淘汰、空快照清卡、失败保现值、断连不打 RPC、形状异常、单飞、失效提示与导航两态）。
- 隔离配置下 node / mobile 双端 tsc 0 error；`ui-guard` / `hooks-guard` 通过。
- **待用户实测**：桌面重启 + 手机端部署后，工具审批超时后横幅应在 ≤15s 内消失；点失效项应给出提示而不是静默。

## 48. 手机端执行中切权限模式的「生效时机」说明（2026-10-29，功能设计遗漏补齐与收口，契约 489，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）

桌面 `SettingEffectToast`（2026-08-18）早已按引擎给「切换生效说明」，手机端权限切换此前**全程静默**（契约 373 只覆盖模型切换）：用户在执行中改权限模式，既看不到新档何时生效，也无从判断「新审批还弹不弹」。

### 改法

- **唯一出口（`mobile/src/components/permissionSwitch.ts` 新建）**：更多菜单的权限切换收口到 `switchPermissionMode` —— `session.setMode` → 刷新 runtime → 提示；顺带承接「选中即关抽屉」与失败提示（「切换失败 / Failed to switch」，此前失败路径在页内散落）。
- **生效时机判定（`@shared/permissionSwitchEffect` 单一真源）**：执行中（`running` / `awaiting`，与桌面 `effectBusy` 同口径）且档位**真变**（同档重选不提示）时按引擎给 4.5s toast —— 宿主侧即时放行（opencode / dsh）／新询问即时但已弹出的卡仍需手动（claude / kimi）／omp 切 YOLO 即时放行且回合结束后重启固化／omp 其他档位回合结束后重启才生效／本回合不变（codex / antigravity）；**空闲态不打扰**（切换即生效，不必每次点选都弹一条）。
- **i18n**：新增 `settingEffectPermLive` / `settingEffectPermLivePending` / `settingEffectPermOmpYolo` / `settingEffectPermTurnEnd` / `settingEffectPermNextTurn` / `settingEffectPermNone` 六键，中 / 英 / `types.ts` 三处齐备（契约 206）。

### 涉及文件

`mobile/src/components/permissionSwitch.ts`（新建）/ `mobile/src/pages/SessionPage.tsx`（更多菜单权限行接线）/ `mobile/src/i18n/{zh,en,types}.ts` / `src/shared/permissionSwitchEffect.ts`（新建，判定真源）/ `src/shared/permissionModes.ts`（权限档继承回落）。

### 验证

- 定向 5 文件 **47 例全绿**（含 `mobile/src/pages/SessionPage.permissionModes.test.tsx` 的「执行中有提示 / 空闲无提示」两条守卫、`src/shared/permissionSwitchEffect.test.ts` 逐引擎与方向分支）。
- `tsc` node / web / tests / mobile 四配置零错误；`arch-budget-guard` `SessionPage.tsx` 低于基线；按契约 417 未跑全量。
- **待用户实测**：手机端执行中（Working / 等审批）切权限档应出现生效时机说明，空闲时切换不弹提示。

### 行为口诀

**「静默的切换等于没有交代生效时机」**。

## 49. 1-RTT 游标增量回放、后台流抑制与三端状态门禁收口（2026-11-18，功能设计遗漏补齐 + 纯 bug 修复，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）

- **① 1-RTT 断线游标增量回放与后台高频流抑制（`src/main/remote/remoteSessionResume.ts`）**：为所有经 `RemoteService.push()` 广播的业务事件维护单调递增游标 `(hostEpoch, seq)` 与有界环形缓冲（条数 256 / 总字节 512KB / 年龄 10 分钟三重封顶）；`session.stream` / `session.taskProgress` 高频增量不入环，仅折合为轻量 `session.invalidate { sessionId }` 占位；`auth` 携 `resume` 握手时判 `up-to-date` / `replayed`（尾部幂等快照去重） / `stale`；手机切入后台（`device.setVisibility { hidden: true }`）后跳过该连接的高频流式推送并记录 `dirtySessionIds`，切回前台时一次性交还，避免中继慢消费者积压判死与后台耗电。
- **② `session.runtime` 增量补丁清键语义修正（`src/shared/remoteRuntimePatch.ts`）**：`mergeRemoteRuntimeView` 处理 `partial: true` 增量更新时，将除 `goal` 之外所有 `null` 值属性删除（`JSON` 无法传 `undefined`，清除字段以 `null` 编码），同时保留 `goal: null` 合法清零语义。
- **③ 忙闲 / 压缩 / 归档门禁单一真源（`src/shared/sessionActivity.ts`）**：主进程与桌面/手机双端共用 `isSessionTurnActive`、`isConversationBusy`、`isSessionArchiveBlocked`、`canCompactSession`，消除三端状态判定分叉。
- **④ 验证**：`src/main/remote/remoteSessionResume.test.ts`、`src/shared/remoteRuntimePatch.test.ts`、`src/shared/sessionActivity.test.ts`、`test/snapshot/projectionParity.test.ts` 通过；`npm run typecheck` 通过。按契约 417 **未跑全量**；真机前后台切换与断线重连**待用户实测**。

## 50. 手机 PWA 回前台无感恢复：中继心跳宽限、自适应探活、探死秒级换腿与 UI 宽限（2026-11-18，功能设计遗漏补齐 + 纯 bug 修复，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）

用户报「PWA 退回后台，再回来就要重连」。全链路走查确认不是错觉，而是五层叠加：**中继 30s 单拍未回 pong 即 `terminate`**（比 NAT 先杀掉被系统挂起的手机连接）、桌面不知道手机在后台仍每 300ms 推 `session.stream` / `session.taskProgress`（中继慢消费者 `2MiB` 两拍强杀）、客户端僵尸 socket 探活固定盲等 `6s`、`probe-dead` 重建绕过 `onLost` 把已探通的备用腿扣在 `pendingWinner` 里干等 `12s`（最坏 `6s + 12.4s = 18.4s`）、回前台三处监听各自抢跑裸发全量刷新（约 20 个 RPC）且 UI 零宽限把毫秒级自愈渲染成断线焦虑。判据：中继心跳 / 探活超时 / 回前台协调 / UI 宽限 / 后台写盘五处都属**功能设计遗漏**（只按「前台最坏网络」规划，没规划移动 OS 挂起这一常态），`probe-dead` 未置 `legFailed` 属**纯 bug**（状态机漏置失败位）。

- **① 中继心跳按角色分档（`resources/relay-server/relay.js`）**：`host` 连续 **2 拍**（约 60s）无响应才终止、`client` 放宽到 **4 拍**（约 120s），`pong` 与**任意业务帧**（`message`）都复位 `missedPings`；心跳周期可经 `RELAY_HEARTBEAT_MS` 注入（真子进程回归用），默认仍 30s。慢消费者 `2MiB` 两拍终止的既有防线保留不动。
- **② 客户端自适应探活与单飞（`mobile/src/rpc/client.ts`）**：`RpcClient` 追踪 `lastInboundAt`，`foregroundProbeTimeoutMs()` 在「距上次服务端入站帧 ≥ `PROBE_STALE_INBOUND_MS`（45s）」时把回前台探活超时从 `PROBE_ALIVE_TIMEOUT_MS`（6s）收窄到 `PROBE_STALE_TIMEOUT_MS`（1.5s），否则维持 6s（契约 18）；同 socket 并发 `probeAlive` **单飞**复用同一条 `device.ping`，探死只记一次超时；探死路径先广播 `onProbeDead` 再 `forceReconnect('probe-dead')`；存活且服务端支持游标时改走 `device.setVisibility { hidden: false }`，只对回传的 `dirtySessionIds` 逐个派发 `session.invalidate`，**不再全量刷新**（§49 的 1-RTT 回放消费侧）。
- **③ 隐藏停表与半死握手作废（`mobile/src/rpc/client.ts` / `mobile/src/store/remoteStore.ts`）**：`setPageVisible(false)` 停掉 `pingTimer` 并向桌面发 `device.setVisibility { hidden: true }`（4s 超时、失败静默），回可见且已 `ready` 时恢复 20s 心跳；后台期间创建、仍停在 `CONNECTING(0)` 的 socket（隐藏期创建或已陈旧 ≥ `HIDDEN_CONNECTING_STALE_MS` 2.5s）回前台立即 `forceReconnect('connect-timeout')`，不再傻等系统握手超时。
- **④ 探死秒级换腿（`mobile/src/store/relayFailover.ts`）**：新增 `onProbeDead()` —— 已在跑一轮且有 `pendingWinner` 时置 `legFailed` 并立即兑现胜者，否则置 `probeDeadPending`；紧随其后的 `onConnecting()` 消费该标记：`legFailed = fromProbeDead`（不再无条件写死 `false`），head start 由 400ms 收窄到 **200ms**，首个 `reachable` 候选立即切腿而不再等满 12s 单地址预算；200ms 内同腿恢复 `ready` 则标记作废、不换腿。`onReady` / `stop` / `onManualSwitch` / `retryNow` 复位该标记。
- **⑤ 物理网卡切换快路（`mobile/src/store/remoteStore.ts`）**：监听 `navigator.connection.type` 的**真实传输类型**变化（忽略 `none`、未变与 `effectiveType` 波动），页面可见且凭据齐全时：已 `ready` 走 `probeAlive(800)` 快探，失败即 `onProbeDead` + `forceReconnect('probe-dead')`；正卡在 `connecting` / `authenticating` / `reconnecting` 直接判死重建（Wi-Fi ↔ 蜂窝切换源 IP 必变，旧连接 100% 必死）。
- **⑥ 回前台请求收敛（`mobile/src/store/remoteStore.ts` / `mobile/src/pages/HomePage.tsx`）**：全局 `onForeground` 先 `ensureForegroundConnection()` + `failover.onForeground()`，**探活通过后**才按需补 `refreshRaces()`（仅未加载 / 存在未收尾赛马 / 位于 `#race`）与 `reconcileApprovals()`（仅有待审批）；首页回前台先 `waitReady(6_000)` 再 `fetchPendingMerge()`，`sessionsLoaded` 已同步时不再整轮 `refreshAll`；`refreshAll` 的非手动非配对入口同步刷新 `autoRefreshLastAt` 节流锚点，根除「裸发 `refreshAll` 绕过 1.5s 节流 → 探活回来再刷一遍」的双刷风暴。
- **⑦ 连接态 UI 宽限（`mobile/src/hooks/useConnStateGrace.ts` 新建 / `ConnIndicator.tsx` / `HomePage.tsx`）**：新增 `useDisplayConnState()`（`RECONNECT_UI_GRACE_MS = 1_500`）—— 本次已就绪过、又跌入 `reconnecting` / `authenticating` / `connecting` 的瞬态时，1.5s 内保持展示 `ready`，超窗或 `disconnected` 立即如实透传；冷启动（从未就绪）不延迟，首屏反馈零延误。底栏圆点与首页拉霸动效改读该状态，`<1.5s` 快速重连不再闪黄灯。
- **⑧ 会话页无感对账（`mobile/src/pages/session/sessionScrollHelpers.ts` / `useSessionMessages.ts`）**：`FOREGROUND_SYNC_MAX_ATTEMPTS` 8 → **16**（约 11.2s 预算，覆盖切网换腿耗时），新增 `SYNC_PILL_DELAY_MS = 450` 静默窗 —— 自动回前台传 `silentGrace`，450ms 内对账完成则顶部同步胶囊与 Header 转圈**零闪现**（手动刷新仍立即显示，守住 `HeaderRefresh` 语义）；探活复用 `foregroundProbeTimeoutMs()`，且**只有仍处 `ready` 时**才补踢 `probe-dead`，避免把 `ensureForegroundConnection` 刚建好的新 socket 二次掐死（纯 bug）。
- **⑨ 后台存储静默（`mobile/index.html` / `mobile/src/log/bootTrace.ts`）**：内联心跳前 15s 保持 250ms 高精度，之后降频到 3000ms（写盘开销降 12 倍）；`visibilitychange → hidden` 先补写一次终态快照再停表、回可见恢复（`pagehide` 停表，bfcache 的 `persisted` 除外）；`bootTrace` 的 `localStorage` 镜像同口径（hidden 一次终态 + 停表，visible 恢复），降低后台进程 I/O 唤醒权重、减少被系统强杀。

### 涉及文件

`resources/relay-server/relay.js` / `src/main/remote/relayHeartbeat.test.ts`（新建）/ `mobile/src/rpc/client.ts` / `mobile/src/rpc/client.pingFailover.test.ts` / `mobile/src/store/relayFailover.ts` / `mobile/src/store/remoteStore.ts` / `mobile/src/store/remoteStore.relayFailover.test.ts` / `mobile/src/hooks/useConnStateGrace.ts`（新建）/ `mobile/src/hooks/useConnStateGrace.test.tsx`（新建）/ `mobile/src/components/ConnIndicator.tsx` / `mobile/src/pages/HomePage.tsx` / `mobile/src/pages/session/sessionScrollHelpers.ts` / `mobile/src/pages/session/useSessionMessages.ts` / `mobile/index.html` / `mobile/src/log/bootTrace.ts` / `mobile/src/log/bootTrace.test.ts`；桌面侧游标与 `device.setVisibility` 见 §49（`src/main/remote/remoteSessionResume.ts` / `rpcDeviceHandlers.ts` / `rpcHandler.ts`）。

### 验证

- 定向 **14 文件 173 例全绿**：`relayHeartbeat`、`remoteSessionResume`、`remoteService.multiConn`、`remoteService.auditFixes`、`rpcClientMock.parity`、`client.pingFailover`、`client.relayFailover`、`remoteStore.relayFailover`、`useConnStateGrace`、`ConnIndicator`、`HeaderRefresh`、`HomePage.relayFailover`、`useForeground`、`bootTrace`（`relayHeartbeat` 为真子进程 + 注入 `RELAY_HEARTBEAT_MS` 驱动，验 host 2 拍 / client 4 拍 / 业务帧续命）。
- **契约 203 能红自检**：把 `relayFailover` 的 `legFailed = fromProbeDead` 改回 `false`，`T2-24` 立刻转红（`expected [] to deeply equal [ { url, cause: 'relay-rotate' } ]`），恢复后复绿。
- `npm run typecheck:node` / `tsc -p tsconfig.web.json` / `typecheck:mobile` / `typecheck:tests`、`hooks-guard`、`arch-budget-guard`（新增越界 0）、`rpc-wire-parity-guard`（missing 0 / stale-timeout 0）、`npm run build:mobile` 均通过；按契约 417 **未跑全量**。
- **待用户实测**：① 短切后台 30–90s 回来底栏不闪「重连中」、顶部不闪同步胶囊；② 锁屏 3 分钟以上回来约 1.5s 内判死并 1-RTT 增量补齐；③ 家庭 Wi-Fi（局域网中继）切 5G 后 1–2s 内自动换腿（不再 18s 卡死）。公网自建中继需同步更新重启 `relay.js` 才生效（内置局域网中继随桌面端生效）。

### 行为口诀

**「入站静默过半分钟就短探，探死先告知换腿再重建；隐藏停表不推流，回来只补脏会话；宽限一秒半，灯不闪」**。

## 51. 跨端状态同步因果版本化与推送事件契约单一真源（2026-11-21，功能设计遗漏补齐 + 纯 bug 修复，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目 · 契约 638/639）

用户附手机截图报「手机首页这张卡左侧星轨一直在转（运行态），点进去却是完成态」，并追问「桌面端早就完成了，手机列表还是运行态，双端怎么不一致」。逐层取证后确认是**三条独立缺陷叠加**，其中两条属**功能设计遗漏**（跨端「推送 + 拉取」两路各自齐全，但**二者之间的因果顺序**与**快照字段的原子性**从未被设计），一条属**纯 bug**（实现与既有设计不符）。

### 51.1 根因（三层叠加，可独立复现）

- **① 展示聚合布尔把两个独立真源折叠成不可逆的一位**：`xagentDigestFields` 只下发 `bgActive = 普通引擎后台活跃 ‖ 宿主 XAgent 活跃`，手机端 `useMobileXAgentStore.parentSignals`（实时推送写入）与 `remoteStore.digests`（拉取写入）之间没有任何对账，UI 只能做 `digest.bgActive || parentSignals[sid].active` 的**单调 OR 合并（只亮不灭）**；断线窗恰好漏掉 XAgent 终态推送后，`active: true` 在本 PWA 生命周期内永不收敛（`unpair` 才清）。属功能设计遗漏：**没有把「参与断线收敛的快照必须可还原为原子事实」写进投影设计**。
- **② 逐实体事件被当成全局幂等回放去重（纯 bug）**：`RemoteSessionResume` 的 `GLOBAL_IDEMPOTENT_METHODS` 收了带 `parentSessionId` 的 `xagent.tasksChanged` 与带 `raceId` 的 `race.updated`，重连 1-RTT 回放时每个 key 只保留最后一条 → 多父会话 / 多场赛马交错时，别的实体的终态帧被静默吞掉。发射端注释明写「某父会话完整任务集」，实现与设计不符。
- **③ 拉取侧裸覆盖，无代次、无在途保护、无生命周期联动（纯 bug）**：`refreshDigests` 直接整表 `set({ digests })`，两个并发 `session.digests` 逆序返回时旧回包会覆盖新状态；在途期间到达的 live 推送不被 pin；归档 / 删除 / 解绑不联动清 XAgent 状态。

同一类「推拉双源」缺陷在本模块历史上已反复出现过（§49 的 1-RTT 回放、契约 485 的审批对账、契约 565 的过程流增量、契约 620 的账号池修订号），说明缺的不是「再补一处补丁」，而是**跨端同步的因果模型与事件契约真源**。

### 51.2 P0 止血（先让症状收敛）

- **原子后台态**：`xagentDigestFields` 新增原子字段 `engineBgActive`（只算普通引擎后台：`projectBackgroundActivity` 的 `engineActive + continuationPending`），与 `xagentActive: boolean` 并列下发；`bgActive` 降级为兼容聚合别名（`engineBgActive || xagentActive`）。`SessionDigest` 同步新增可选 `engineBgActive?: boolean` —— **旧桌面缺省表示「未知」而非 `false`**，手机端据此走补拉而非误判。
- **逐实体回放去重**：`xagent.tasksChanged` 按 `parentSessionId`、`race.updated` 按 `raceId` 分键（`xagent.askReturnReady` 随后纳入同一契约表按父会话去重）。
- **digests 对账**：`refreshDigests` 改为 `beginMobileXAgentDigestSync` / `commitMobileXAgentDigestSnapshot` / `finishMobileXAgentDigestSync` 三段式 —— 请求代次丢弃旧回包、在途期间收到 `xagent.tasksChanged` 的父会话进 pin 集并以 live 为准、快照含布尔 `xagentActive` 时权威收敛 `parentSignals`、快照外且未 pin 的已归档/删除父会话裁剪；归档 / 删除成功即 `clearMobileXAgentSession`。

### 51.3 P1 结构收口（把正确做法建成默认坑底）

- **① 推送事件契约单一真源 `@shared/remoteEventContracts`（新建）**：30 条桌面→客户端推送事件的**载荷类型**（`RemoteEventMap`）、投递面（`broadcast` / `unicast` / `both`）、载荷语义（`snapshot` / `entity` / `entity-delete` / `stream` / `ephemeral` / `invalidation` / `edge-event` / `lifecycle`）、消费方（`store` / `overlay` / `client-lifecycle`）、回放策略（`ignore` / `append` / `global-idempotent` / `stream-fold` / `entity-latest` / `entity-latest-unless`，含 `approval.new ↔ approval.resolved` 的 `entityFamily` 配对）与同步车道（`RemoteSyncTargetSpec`）在一处登记，并派生 `isResumeIgnoredMethod` / `isResumeStreamFoldedMethod` / `dedupeKeyForRemoteEvent` / `resolveSyncTargetForRemoteEvent`。`RemoteService.push` / `pushTo` 收窄为泛型 `RemoteEventMethod`（`params` 按方法名检查），`RemoteSessionResume` 删掉本地 `Set` / `switch` 分类表。
- **② 宿主因果版本 `@shared/remoteSync` + `src/main/remote/remoteSyncVersions.ts`（新建）**：以 `(producerEpoch, revision)` 为**唯一能裁决「快照与推送谁更新」的权威序**（与回放游标 `(hostEpoch, seq)` 严格区分：后者只决定补投哪些帧）。`evaluateRemoteSync` 输出 `ok` / `retired_epoch` / `epoch_mismatch` / `stale_authoritative` / `stale_key` / `invalid_sync` / `legacy_missing_sync` 七态；`reconcileVersionedCollection` / `reconcileVersionedRecord` 覆盖 push-push、push-pull、pull-push、pull-pull 四种交错，且**「缺项即删除」只在快照版本不旧于相关实体时成立**。宿主侧 `RemoteSyncVersionTracker` 绑定当前 `hostEpoch` 打戳（`stampEvent` / `stampAuthoritative`），epoch 变化自动清零。线协议在 `RpcResponse` / `RpcEvent` / `RemoteReplayEvent` 顶层加**可选** `sync`（裸数组 `result` 形状不变），旧手机忽略未知字段、新手机对旧桌面显式走 legacy 路径；`REPLACE_PROTOCOL_VERSION` 不升。
- **③ 客户端门控 `mobile/src/store/syncRequestGate.ts`（新建）**：`beginPull` / `resolveCollectionPull` / `resolveRecordPull` / `resolveScopedRecordPull` / `acceptScalarPull` / `abortPull` / `resetAll` / `setAuthoritativeEpoch` 统一收口「有 `sync` 走版本仲裁、无 `sync` 走拉取代次 + 在途推送 pin」。已接入的面：`refreshAll` 六路并发（过期代次只放弃本域，不再顺手覆写审批/通知/Cron/设置）、`reconcileApprovals`（按 `(sessionId, requestId)` 分键）、`subagentApply`（按引擎分键 + pin）、`session.getQueued`（按会话）、`screencast.activity`（按 `(sessionId, kind)`）、`session.digests`、`session.list`。
- **④ 宿主投影所有权 `mobile/src/store/remoteHostProjection.ts`（新建）**：`buildHostProjectionResetPatch` 一次性复位**全部**宿主投影（设置、运行态、审批、通知、Cron 与运行台账、赛马、XAgent、Antigravity 预热、subagent 生效证据、设备指标、消息/流缓存…），取代 `unpair` / `setPairingTarget` 里那份「手写长补丁」（原实现漏清 `subagentApplyEvidence` / `antigravityWarmupStatus` / `settings` / `runtimeBySession` 等）；本机草稿保留、本地未发送队列项标记 `paused`，不会误发到新主机。
- **⑤ `session.toolActivity` 补权威快照出口**：`ScreencastHub.toolActivitiesFor(sessionId)` + 新 RPC `screencast.activity`（`rpcSystemRoutes` 注册、`rpcDeviceHandlers.screencastActivity` 经 `requireRemoteSession` 校验并打 `('toolActivity', sessionId, false)` 戳）。手机端进入会话页/重连时拉一次，`reconcileToolActivitiesSnapshot` 按 `(sessionId, kind)` 分键对账 —— 断线漏掉 `acting: false` 边沿后 `LiveScreenPill` 不再永久常转。
- **⑥ 1-RTT 重连恢复**：`LiveScreenOverlay` / `TerminalOverlay` 除 `onRefresh` 外同时消费 `client.onState` 的 `ready` 边沿（同 tick 经微任务合流，只重订阅一次），解决「`up-to-date` / `replayed` 不触发 `onRefresh` → 画面黑屏、终端不补 replay」；投屏侧每次重订阅前重置 `lastFrameIdRef`（桌面 `detachConn` 会销毁 `SessionStream`，新流 `frameSeq` 从 1 起，不重置会把新帧当乱序旧帧全丢），终端侧恢复时先 `term.reset()` 再写 `replay`（避免整段历史重复追加）。

### 51.4 P2 长效治理（门禁 + 故障矩阵）

- **W5 / W6 静态守卫（`scripts/rpc-wire-parity-guard.mjs` 扩展，37 个 `--selftest` fixture）**：W5 双向穷举 —— 桌面实际发射集合与 `REMOTE_EVENT_CONTRACTS` 必须互为子集（漏登记 / 幽灵条目均红）、每条必须声明 `delivery` / `payloadKind` / `consumer` / `replay` 且消费方与移动端断言对齐，允许清单条目必须带 `reason` + `owner` + 未过期 `expiresAt`（防豁免垃圾化）；W6 强制 `remoteSessionResume.ts` 从 `@shared/remoteEventContracts` 取分类、禁止再出现本地事件分类 `Set` 或 ≥3 字面量的多分支 `switch`。
- **故障矩阵 `test/integration/remoteSyncFaults.test.ts`（D1–D11，新建）+ 性质测试 `test/integration/remoteSyncProperty.test.ts`（`fast-check` 参考模型对拍，新建）+ 夹具 `test/helpers/remoteSyncHarness.ts`（新建）**：用真实 `RemoteSessionResume` / `remoteSyncGate` / `raceSnapshotReducer` / `xagentRemoteActions` / `antigravityPoolCache` 串起「宿主产生序 vs 手机到达序」的 11 个维度（多实体交错回放、双 RPC 逆序、双向 push-RPC 错序、push 乱序与重复投递、`≤ snapRev` 删除与 `> snapRev` 保留、host epoch 重启、老桌面缺 `sync`、`race.list` 成员资格、`toolActivity` 边沿漏推、`unpair` 全量复位、原子 `engineBgActive` 收口 + `device.revoked`）。
- **顺带修掉的四个同族竞态**：`UsageStatsTab` 的 `usage.stats` / `usage.providerQuota` 拉取加请求代次；`AntigravityWarmup` 的本地编辑态改为**规范值签名 + 脏标记**同步（值等价的新对象不再重置草稿，聚焦未编辑时 blur 采纳服务端值）；`raceSnapshotReducer.applyRacePullList` 支持 `pinnedRaceIds` / `baselineCursors` —— 在途 `race.list` 不再抹掉期间新推送的赛马；`resolveRefreshAllPatch` 过期代次不再越界覆写其它域。

### 51.5 涉及文件

**新建**：`src/shared/remoteSync.ts`、`src/shared/remoteEventContracts.ts`、`src/main/remote/remoteSyncVersions.ts`、`mobile/src/store/syncRequestGate.ts`、`mobile/src/store/remoteHostProjection.ts`、`test/helpers/remoteSyncHarness.ts`、`test/integration/remoteSyncFaults.test.ts`、`test/integration/remoteSyncProperty.test.ts` 及对应单测（`remoteSync.test.ts`、`remoteEventContracts.test.ts`、`remoteSyncVersions.test.ts`、`syncRequestGate.test.ts`、`mobile/src/rpc/client.test.ts`、`remoteStore.digests.test.ts`、`LiveScreenOverlay.reconnect.test.tsx`、`TerminalOverlay.reconnect.test.tsx`、`UsageStatsTab.race.test.tsx`、`AntigravityWarmup.sync.test.tsx`）。
**改造**：`src/shared/remote.ts`、`src/main/remote/{remoteService,remoteSessionResume,rpcShared,remoteProjectionHelpers,RemoteProjectionSubscriber,xagentRpc,screencastHub,rpcSessionReadHandlers,rpcSessionControlHandlers,rpcCronSkillHandlers,rpcDeviceHandlers,rpcSessionRoutes,rpcSystemRoutes,rpcCronSkillRoutes,rpcEngineRoutes,antigravityWarmupRpc}.ts`、`mobile/src/{App.tsx,pages/session/useSessionMessages.ts,rpc/client.ts,rpc/protocol.ts,store/{remoteStore,remoteStoreEvents,xagentRemoteActions,raceSnapshotReducer,taskProgressOverlay}.ts,components/{LiveScreenOverlay,TerminalOverlay,UsageStatsTab}.tsx,components/settings/AntigravityWarmup.tsx}`、`scripts/rpc-wire-parity-guard.mjs`。

### 51.6 验证

- 定向 **40 文件 342 例全绿**（含 `remoteSync` 31、`remoteEventContracts` 21、`remoteSyncVersions` 7、`syncRequestGate` 15、D1–D11 故障矩阵 11、`fast-check` 性质 6、`remoteSessionResume` 9、`xagentRpc` 5、`screencastHub` 11、`SessionCard.bgBadge` 12、两个叠加层重连 9、`UsageStatsTab` 17、`AntigravityWarmup.sync` 3、`remoteStore.*` 全量）；`npm run typecheck` 四段、`rpc-wire-parity-guard`（`--selftest` 37 fixture、W5 0 问题、W6 0 问题）、`check-reuse`、`arch-budget-guard`、`arch-hub-guard`、`check-deps`、`hooks-guard` 均通过。按契约 417 **未跑全量**。
- **契约 203 能红自检**（改坏即红、随即还原）：① 从契约表移除 `terminal.data` → W5 报「桌面 push 未登记」退出码 1；② 在 `remoteSessionResume.ts` 塞回本地 `IGNORED_BROADCAST_METHODS` → W6 退出码 1；③ `syncRequestGate.acceptPush` 绕过 `evaluateRemoteSync` → D4/D6 转红；④ 保留 `antigravityWarmupStatus` / 禁用 `baselineCursors` → D10 / D8 转红。
- **待用户实测**：① 手机端开多个父会话 XAgent 后熄屏断网，等桌面侧子任务完成再回手机（短断线 `replayed` 与长断线 `auth-ok` 各测一次）—— 期望已完成会话星轨立即熄灭、仅真实引擎后台任务仍亮；② 投屏 / 终端叠加层切后台再回来 —— 期望自动重订阅并续帧、终端不重复整段历史；③ 桌面新建赛马同时手机下拉刷新 —— 新赛马不被列表刷新吞掉；④ 用量页快速切筛选、Antigravity 预热页编辑提示词时来推送 —— 期望最后一次选择生效、草稿不被覆盖；⑤ 保留草稿与本地待发队列后取消配对 / 换主机 —— 期望旧主机状态清零、草稿保留、队列暂停不误发。

### 行为口诀

**「推送与快照都要带同一个宿主版本，谁新谁赢；快照只下原子事实，删项只许在快照不旧时成立；重连先补脏再重订阅，切主机整块清、草稿留着不动」**。

## 52. 零 VPS 远程通道（Tailscale Serve）与可扩展通道提供方（2026-11-22/23，功能设计遗漏补齐 · 契约 657）

用户问「开源发布要用户自备 VPS，远程功能门槛太高，我记得有个 T 开头的免费通道」；确认是 **Tailscale Serve**（WireGuard 加密 + 自动签发正规 HTTPS + 仅 Tailnet 内可见，Personal 档免费）后要求「基于 Tailscale Serve 落地」，并追加「Tailscale 和 VPS 的架构要做到高内聚低耦合，以后增加新通道不冲击现有架构」。

### 52.1 判据

- **功能设计遗漏一：通道接入方式只有「手工接线」一种**。原实现里 `RemoteService` 逐个持有 `LanRelayService` 具体类，`effectiveRelayUrls` / `advertisedRelayUrls` / `resolveCa` / `updateConfig` / `dispose` / `statusView` 各自点名拼接；配置与状态也平铺在共享层（`relayUrl` + `lanRelayEnabled` + 具体视图字段）。后果不是「少一处抽象」，而是**每加一条同类通道要改 8–10 处**（settings / ipc / sanitizer / 组装根 ×2 / 服务聚合 / 设置页标签与判断 / i18n），且前端只能靠「端口号 9191」反推通道来源。
- **功能设计遗漏二：无 VPS 用户没有一等路径**。远程页把「中继地址」当唯一主入口、配对码按钮只在有可用中继时才亮，内置通道被当成附属分线。
- 手机端**不需要改动**即接入新通道（`relayUrl` + `relayCandidates` 多归候选 + 探活换腿本来就是 URL 维度），这一点在落地时被保留为硬约束。

### 52.2 通道本体：Tailscale Serve

- `src/main/remote/tailscaleRelay.ts`（新建）：跨平台 CLI 探测（`platformTailscaleCandidates`）→ `tailscale status --json` 解析（`parseTailscaleStatusJson`）得 `Self.DNSName` 与 `BackendState` → 状态机 `not_installed` / `not_running` / `checking` / `permission_denied` / `magicdns_disabled` / `serve_disabled` / `running` / `error` → 固定端口 `TAILSCALE_RELAY_PORT = 9191`（避开 443 与 LAN 的 9190）。
- 拉起**只绑回环**的明文 `relay.js`（`RELAY_HOST=127.0.0.1` + `RELAY_TRUST_PROXY_IP=1`，同时托管手机端 PWA 静态资源），再由 TLS 终结在最外层：`tailscale serve --bg --https=9191 http://127.0.0.1:9191`。
- Tailnet 未开启 Serve / HTTPS 时 CLI 会打印授权链接并阻塞等待网页批准（最长 120s）：服务流式捕获该链接放进 `actionUrl`，视图额外下发 `awaitingApproval`；停用 / 退出只执行 `tailscale serve --https=9191 off`，**绝不用 `serve reset`**（会误删用户其它 Serve / Funnel 规则）。
- `resources/relay-server/relay.js`：新增 `RELAY_HOST`（支持只绑 `127.0.0.1`）与 `RELAY_TRUST_PROXY_IP=1`（**仅**当底层 socket 来自 loopback 且首跳地址通过 `isIP` 校验时才采信 `X-Forwarded-For`，否则回落 socket 远端地址 —— 否则任意伪造头即可无限开限流桶）；`listen(PORT, HOST, onListening)` 改为端口真正就绪后再输出日志。同时收口两处健壮性：畸形 URI / WS URL 逐请求 `400` / 关连接（不再打崩进程）、`peers` 删除前做对象身份校验（旧 pair 迟到的 `close` 不再误删重连后的新 pair）。
- 子进程托管抽成 `src/main/remote/managedRelayProcess.ts`（新建）：spawn、退避自愈、端口探活、`close` 收口、错误摘要解析；LAN 与 Tailscale 共用，LAN 保留原有父进程看门狗与端口回收。

### 52.3 提供方抽象：`RelayTransportProvider` 注册表

- `src/main/remote/relayProvider.ts`（新建）：`RelayTransportProvider` 只暴露 `id` / `priority` / `sync({ force })` / `dispose` / `legSpecs()` / `advertisedUrls()` / `view()` / 可选证书导出；聚合函数 `collectOrderedLegSpecs` / `collectOrderedAdvertisedUrls` 做稳定排序 + URL 去重（重复地址保留高优先级的元信息与自定义 `ca`）。
- `configuredRelayProvider.ts`（新建）：把原先内联在 `RemoteService` 里的 VPS 主地址（`primary`，优先级 0）与额外中继（`extra`，100）正式收进同一抽象；Tailscale 10 / LAN 20 同接口接入，`providerRegistry.ts` 统一注册内建通道，`index.ts` 的两处组装不再各抄一遍。
- `RemoteService` 改为持有一张通道表：`registerProvider` / `exportProviderCert(id)` / `syncLegs`，腿集合、CA 查找、配对候选、`hasPairingRelay`、状态投影、`dispose` 全部循环派生；单通道 `sync` / `dispose` 异常被隔离并记告警，不再拖垮全部通道；`dispose` 后通道回调不再重建腿，替换同 id 提供方时先换表再销毁旧实例并立即对账。
- 配置通用化（`@shared/remote`）：`RemoteSettings.providers[id] = { enabled, options? }`，`RemoteConfigureRequest.providers[id] | null`；`isRemoteProviderEnabled` **以 `providers[id]` 为准**，legacy 顶层布尔（`lanRelayEnabled` / `tailscaleRelayEnabled`）只作双向兼容别名写入，同请求冲突时 `providers` 胜、`null` 删除不被 legacy 复活；`isValidRemoteProviderId` 拒绝原型链保留键与非法字符，`options` 截断不劈开 UTF-16 代理对。`DeviceRegistry.raw()` 改为全量透传 `settings.remote` 上的非受管扩展字段（契约 34，避免 `touchLastSeen` 抹掉未来通道配置）。
- 状态通用化：`RemoteStatusView.relayProviders[]`（通用卡自动渲染）、每条腿带 `kind` / `label`（前端不再靠端口号猜来源）、`canGeneratePairing` 由主进程权威下发。
- 设置页拆成 `SettingsRemoteTailscale.tsx` / `SettingsRemoteLan.tsx` / `SettingsRemoteProviderCard.tsx`（通用卡：开关、地址复制、可选入口二维码、重试），`SettingsRemote.tsx` 只负责编排。

### 52.4 顺带收口的健壮性（纯 bug，不进功能正文）

`tailscale serve off/on` 竞态（快速关→开残留映射、`off` 失败清标记后不再回收）、异步启动拒绝形成 unhandled rejection、重启探活续体在子进程退出后复活 `localUrl`、LAN Host Secret 轮换与运行中 IP 变化不重启、设置页配对二维码逆序生成展示过期码、前端配置回包逆序覆盖新状态、PIN 保存/清除假成功 —— 均在 `ded045d9` 一轮内按「串行等待 / 代次裁决 / 成功才清标记」收口。

### 52.5 涉及文件

`resources/relay-server/relay.js`；`src/main/remote/`：`configuredRelayProvider.ts`（新）、`providerRegistry.ts`（新）、`relayProvider.ts`（新）、`managedRelayProcess.ts`（新）、`tailscaleRelay.ts`（新）、`lanRelay.ts`、`remoteService.ts`、`remoteIpc.ts`、`index.ts`、`deviceRegistry.ts`；`src/main/config/settingsGroupSanitizers.ts`；`src/shared/{remote.ts,ipc.ts,domain/settings.ts}`；`src/renderer/src/components/{SettingsRemote,SettingsRemoteLan,SettingsRemoteProviderCard,SettingsRemoteTailscale,SettingsView}.tsx`、`src/renderer/src/i18n/domains/settings.ts`。

### 52.6 验证

`npm run typecheck` 四段 + 全链静态守卫通过；定向 `vitest` **24 文件 210 例全绿**（含 `relayProvider`、`managedRelayProcess`、`lanRelayLifecycle`、`relayPairLifecycle`、`relayLoopback`、`tailscaleRelay`、`remoteService.multiRelay`（含合成第三通道接入演练）、`remoteIpc`、`SettingsRemoteProvider`、`i18nParity` / `i18nEnglishPurity`）。按契约 417 **未跑全量**。

### 52.7 待用户实测

① 无 VPS 地址启用 Tailscale，确认出现 `https://<节点名>.ts.net:9191` 且可生成配对码；停用后 `tailscale serve status` 中 9191 映射消失、快速关→开无残留。② 启用局域网中继、导出并安装证书后配对；轮换 Host Secret 或切换本机网络/IP 后确认子进程换新密钥、通告新地址。

### 行为口诀

**「通道只注册不要再接线，腿集合与状态全循环派生；回环才信转发头，停通道只 off 不 reset」**。

## 53. 新用户远程配置向导 + AI 提示词 Tip + 手机端配对探活（2026-11-23，功能设计遗漏补齐 + 纯 bug 修复 · 契约 657/658）

用户问「新用户怎么引导配置远程」，设计稿评审后给出终版口径：**「也不需要展示提示词，就放个可以 tip 弹出内容和一键复制的即可，不需要一键会话。实施。界面要优雅，架构要高内聚低耦合」**。

### 53.1 判据

- **功能设计遗漏（主）**：首配没有任何场景分流 —— 一进页面就是总开关 + 看似必填的中继框 + 高级项（额外中继 / Host Secret / 触控口令）平铺；总开关关闭时子通道开关全部灰掉却不说为什么；「打开手机网页」与「扫码配对」割裂在两处，LAN 甚至没有入口二维码；Tailscale 的「正在等网页授权」与「授权窗口已超时、需去控制台开通」在视图上无法区分。属**系统设计时漏掉了「首配体验」这一层**。
- **纯 bug（同期收口，不进功能正文）**：`handleAuth` 消费 `invite` / `transfer` 后不推状态（桌面永远收不到「已配对」）、LAN 多网卡按字典序取首个（`10.x` / `172.17.x` 的 Docker / WSL 虚拟口排真实 `192.168.x` 之前）、配对期停掉换腿后只盲连 `relays[0]`、Tailscale 授权等待期被任意 `remoteConfigure` 打断、手机端配对超时把 `4004`（桌面离线）/ 证书未信任 / 混合内容 / Tailscale 未连一律报成 `Relay connection timeout`、配对失败后不 `disconnect()` 导致后台继续重连。

### 53.2 向导（`SettingsRemoteWizard.tsx` + `settingsRemoteWizardModel.ts`）

- **触发**：`shouldAutoOpenWizard` 只在「从未配对 + 无任何可用通道 + 无既有通道开关」时自动展开一次（`wizardOpen` 由首帧 `status` 初始化一次，不会因中途连通而自己收起）；老用户随时可用右上角「配置向导」重开；`getWizardBlocker` 先拦 `remote unavailable`（契约 449 降级态）与 `safeStorage` 不可用，避免点按钮静默报错。
- **四步**：`选方式 → 通道就绪 → 手机打开 → 扫码配对`，顶部进度条按真实状态点灯。
- **Step 1 三场景卡**：Tailscale Serve（推荐）/ 局域网直连（同 Wi-Fi）/ 自建中继 VPS（进阶）。点选即在同一次配置里带上 `enabled: true` + `providers[id].enabled: true`；切离本向导自启但未就绪的通道时自动回滚（不动用户原有的其它通道）。
- **Step 2 分场景自检**：Tailscale 两项勾选（客户端与登录态 / HTTPS Serve）+ Linux `--operator` 授权命令复制 + 控制台入口 + 重新检测（`awaitingApproval` 时显等待态而非「已超时」）；LAN 两项勾选（本机中继 / 手机证书）+ 多网卡芯片选择 + 分平台安装步骤（强调**先装证书再打开入口页**，否则 Chrome 禁用 SW / PWA、iOS 独立 PWA 拒绝 WSS）；VPS 展示 Host Secret（只读真源 → 由用户自己写入服务器 `/etc/relay.env`）+ `wss://` 地址提交 + 主腿实时状态与错误（4003 / fake-ip 直接复用既有诊断文案）。就绪判定一律走 `isSelectedChannelReady` 的**单腿**核验（`connected && !lastError`），不看聚合 `canGeneratePairing`。
- **Step 3**：展示所选通道 `pwaUrl`（Tailscale `https://<dns>.ts.net:9191`、LAN `https://<ip>:9190`、VPS 由 `wss://` 推导）与入口二维码 + 复制，并给「先添加到主屏幕再配对」一句提示。
- **Step 4**：就地生成配对二维码（与页面底部共用同一份状态，不重复持有），`detectNewPairedDevice` 按打开向导时的设备基线增量识别新设备 → 完成横幅；`closeBehavior === 'quit'` 时仅在 Windows 提供「一键改为缩到托盘」，其它平台提示保持窗口开启。
- **与设置页搜索共存**：`RemoteSection` 接收 `searchQuery`，有搜索词时强制展开高级区（`SettingsView` 的页内高亮靠扫可见 DOM，折叠会让命中为零）；向导自身不用 `<Section>`，保住「远程页恰好 3 个分节标题」的既有断言。

### 53.3 提示词真源与 Tip（`src/shared/remoteSetupPrompt.ts` + `SettingsRemotePromptTip.tsx`）

- `buildRemoteSetupPrompt({ channel: 'vps' | 'tailscale', lang, platform, state?, errorSummary? })`：纯函数、零平台依赖，端口与单帧载荷直接引用 `TAILSCALE_RELAY_PORT` / `VPS_RELAY_DEFAULT_PORT` / `RELAY_MAX_PAYLOAD_MIB`，杜绝手抄漂移。
- **零凭据红线**：一律占位符 `<YOUR_HOST_SECRET>` / `<YOUR_DOMAIN>` / `<YOUR_VPS_IP>`；带入的界面错误摘要经 `sanitizePromptContextLine` 剥控制符、抹 `Bearer` / `SECRET=` / URL token / UUID / 长令牌并截断；提示词要求 AI 不索要真实密钥、不用会进 shell history 的 `echo` 写密钥、不 `cat /etc/relay.env`，由用户从桌面设置页复制后离线写入 `chmod 600` 的 `/etc/relay.env`。
- **护栏清单**：Tailscale 禁 `serve reset` / 禁 `funnel` / 禁另起一份 `relay.js` 抢 9191；VPS 禁公网 `ws://` 与开放 9090、禁覆盖既有 Caddy/Nginx 站点、禁 `curl -k`、禁 `/assets/*` 回落 `index.html`（防 2026-09-26 白屏）；代理 TUN 开启时禁强杀代理内核、禁擅自开 DNS 覆写；并明确要求从本机 `resources/relay-server/{relay.js,package.json,mobile/}` 取正源，**不要**跑仓库里过期的 `deploy-standalone.sh` / `install.sh`。
- `RemotePromptTipButton`：主按钮**点击即一键复制**（复制成功换勾 + 「已复制」），悬停经 `<Tip interactive>` 打开只读预览，右侧眼睛按钮经 `<Tip pinOnClick>` 固定浮层（Esc / 点外关闭），浮层内还有复制按钮；标题旁常驻「已脱敏」徽标。**页内绝不平铺提示词正文**，`en` 分支保持纯英文零 CJK。
- 落位：VPS 通道卡与向导 VPS 步骤常驻「AI 配置提示词」；Tailscale 仅在真实卡点态（`not_installed` / `not_running` / `permission_denied` / `error`）出现「AI 排障提示词」，运行态只在底部留轻量入口；LAN 不设主路径入口（动作都在手机系统设置里）。

### 53.4 主进程配合

- `remoteService.handleAuth`：`invite` / `transfer` 配对成功后 `pushStatus()`（新增设备即时进 `status.devices`）。
- `RemoteConfigureRequest.retryProviderId`（校验 `isValidRemoteProviderId`）→ `updateConfig({ forceProviderId })` → `provider.sync({ force: true })`：显式「重新检测」才强制重探。
- `tailscaleRelay.sync({ force })`：非强制时对 `running` / `checking` / **`serve_disabled` 且 `activeServeHandle` 在途** 三种态幂等短路，普通配置变更不再打断等授权；`view()` 增 `awaitingApproval`。
- `lanRelay`：`lanEndpoints()` 按「非虚拟网卡优先 → `192.168.x` > `10.x` > `172.16-31.x`」排序（`docker*` / `vEthernet` / WSL / Hyper-V / VM / Tailscale / VPN 等虚拟口降权），`view()` 透出 `endpoints[]` 与 `pwaUrl`，证书 IP 集合按排序集合比对避免无谓重签。

### 53.5 手机端配对（`mobile/src/pages/PairPage.tsx`）

- 未安装为独立 PWA 时在配对卡下方挂 `InstallCard`（此前只挂在配对后的设置页，且启动时已 `preventDefault` 掉原生安装横幅）。
- 「从哪获取配对码？」折叠指引（桌面 设置 → 工具 → 远程连接 → 生成配对二维码）。
- **先探活再连**：对 `[offer.relay, ...offer.relays]` 并发 `probeRelayReachability`，命中首个 `reachable` 即中止其余并连它；全部失败按 `host-offline` / `capacity` / 全 `invalid`（混合内容）/ 含 `ts.net`（Tailscale 未连）/ 私网地址（证书未信任）/ 超时给出专用文案，并 `client.disconnect()` 停止后台重连。
- 扫码框误扫到 `http(s)://` 入口码时提示「这是入口网址二维码，请回桌面点『生成配对二维码』」；相机权限被拒单独提示；两条配对分支统一 `await finishPair(...)`。

### 53.6 涉及文件

**新建**：`src/shared/remoteSetupPrompt.ts`、`src/renderer/src/components/{settingsRemoteWizardModel.ts,SettingsRemoteWizard.tsx,SettingsRemotePromptTip.tsx}`、`mobile/src/pages/PairPage.test.tsx` 与对应单测（`remoteSetupPrompt.test.ts`、`settingsRemoteWizardModel.test.ts`）。
**改造**：`src/shared/{remote.ts,ipc.ts}`、`src/main/remote/{relayProvider,remoteService,remoteIpc,lanRelay,tailscaleRelay}.ts`、`src/renderer/src/components/{SettingsRemote,SettingsRemoteLan,SettingsRemoteTailscale,SettingsView}.tsx`、`src/renderer/src/i18n/domains/settings.ts`、`mobile/src/pages/PairPage.tsx`、`mobile/src/i18n/{types,zh,en}.ts`。

### 53.7 验证

`npm run typecheck` 四段 + 全链静态守卫全绿（`arch-budget-guard` 新增越界 0、`ui-guard` U1–U9 OK、`i18nEnglishPurity` 零 CJK、`ipc-surface-parity` / `rpc-wire-parity` 通过）；本轮 28 个改动文件 `scope-guard` 通过；定向 `vitest` **16 文件 131 例全绿**（`remoteSetupPrompt` 3、`settingsRemoteWizardModel` 4、`lanRelayLifecycle` 3、`lanRelayWiring` 4、`relayPayloadLimit` 3、`tailscaleRelay`、`remoteService.multiRelay` 10、`remoteIpc` 16、`relayProvider` 7、`index` 12、`SettingsRemoteProvider`、`SettingsRemoteTailscale` 2、`SettingsView.keepAlive` 6、`PairPage` 3、`i18nParity`、`i18nEnglishPurity` 11）。按契约 417 **未跑全量**。

### 53.8 待用户实测

① 桌面「设置 → 远程连接」未配置态自动展开向导，点「启用并检测 Tailscale」/ 切「自建中继 VPS」，悬停与点击眼睛看 Tip 预览、点主按钮一键复制（内容应无任何真实密钥/IP）。② 启用局域网中继导出证书，手机装信任后用入口二维码打开 PWA 再扫配对码，确认桌面完成横幅即时出现、手机未安装时配对页出现安装卡；故意扫入口码应提示「这是入口网址二维码」。③ 真机 Tailscale：`awaitingApproval` → 网页批准 → 运行态地址与二维码出现；点重新检测触发强制重探；停用后 `tailscale serve status` 中 9191 消失。

### 行为口诀

**「先分流再开通道，就绪看单腿；提示词只给 Tip 与一键复制、绝不带真凭据；配对先探活再连，等授权别打断」**。

---

## 54. 手机端作答提问卡后立刻出现「问题 + 作答」回显卡：交互事件补发整窗重拉信号（2026-12-02，功能设计遗漏补齐 + 纯 bug 修复（BP-ENG-001）· 契约 754，详见 [00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目）

### 54.1 用户诉求与现场

- 两处反馈：① Antigravity 会话里模型问「根目录就剩 15 MB 了，怎么释放？」，桌面与手机**都没有弹提问卡**，顶栏挂着 `?`、流尾停在 `Waiting for approval`，用户手动点停止才解开；② 重启客户端后同一会话再问，手机弹卡了，但**作答后消息流里没有那张「AI 提问 → 我选了哪个」的回显卡**。
- 桌面消息库（`messages/<sessionId>.json`）取证：前一天第 4 回合的三问 `elicitation-1:0` / `:1` / `:2` 已作答留存；第 6 回合与第 32 回合的新提问算出的 `requestId` 与它们**完全相同**，于是新卡被判「旧卡重放」丢弃，作答反而把十几小时前的旧卡 `answeredNote` / `resolvedAt` 就地改写。

### 54.2 判据

- **① 纯代码 bug（已登记 BP-ENG-001，不入功能列表）**：`AntigravityAdapter` 用实例字段 `elicitationCounter` 自增造提问流 id（`elicitation-1:0` …），适配器代重建即从 1 重计 —— 与**契约 326**「引擎自造提问 / 审批 requestId 必须每次造流唯一」的既有口径不符，属实现漂移。同进程重建时 `ApprovalTracker.recentlyResolved` 直接挡下新卡（两端都不弹）；重启后内存台账清空、卡片能弹，但落盘消息库里的旧卡仍按同 id 命中，折叠层丢弃新卡、作答覆盖旧卡（没有回显卡）。
- **② 功能设计遗漏（本模块收口）**：手机端消息流的刷新触发源此前只覆盖 `thinking.delta` / `tool.upsert` / `plan.update` / `user.echo` / `session.noteAppended` 等，**未规划交互事件** —— `permission.request` / `permission.resolved` 只推 `approval.new` / `approval.resolved`（只动审批列表），不作整窗重拉。答案落盘后手机端要等下一次无关事件（工具行 / 思考 / 回合收尾）才拉得到那张已答 `ask_user` 回显卡；模型进入静默思考时，用户看到的就是「答完了什么都没发生」。

### 54.3 改法

- **提问流 id 跨代唯一（`src/main/engine/antigravity/AntigravityAdapter.ts`）**：删 `elicitationCounter`，`nextElicitationId` 改 `` `elicitation-${randomUUID()}` ``（多问仍在其后拼 `:${index}`，`__back__` 重开语义不变；与 claude / codex / dsh 的 `randomUUID` 口径对齐）。
- **交互事件补发重拉信号（`src/main/remote/remoteProjectionHelpers.ts`）**：抽 `hasStreamTarget()`（`hasStreamConsumer` 优先，缺省退回 `isRemoteEventVisible`）与 `emitSessionInvalidate()`（`pushSessionInvalidate` 优先，缺省退回 `push('session.invalidate')`）；`permission.request` 在「新卡 / 合法 `reopen` 卡」以及「`tracker.add` 因可见性不收录但仍有流消费端（`sidechat`、赛马泳道）」时推重拉；`permission.resolved` 只要有流消费端就推。已收卡同 id 重放（`recentlyResolved` 挡下、`card === undefined`）与打开中同 id 原位升级（`duplicateSurface`）**不重复推**；归档会话不推。
- **回显卡本体不动**：手机端 `QuestionRecordCard`（`mobile/src/components/TurnStats.tsx`，见 [04-113](04-113-mobile-approval-plan-review-and-implementation-state.md)）早就按 `answeredOptionId` / `answeredNote` 渲染「✓ 选项名 / Other: 原文 / 跳过」——缺的只是「作答后把最新落盘消息拉下来」这一个信号，故本次不在 UI 侧另加状态。

### 54.4 测试

- `src/main/engine/antigravity/AntigravityAdapter.test.ts`：新增契约 326 跨代重建用例（两个适配器实例 + 同一 `ApprovalTracker` + 同一折叠消息库：新卡照常收录、两张 `ask_user` 并存、旧卡 `answeredNote` / `resolvedAt` 不被改写）；既有 elicitation 用例改从事件读 `requestId` 并断言 `/^elicitation-[0-9a-f-]+:0$/`（多问同前缀、`__back__` 重开）。
- 新建 `src/main/remote/remoteService.approvalInvalidate.test.ts`：可见会话新卡推 `approval.new` + `session.invalidate`；打开中重放不重复推；已决重放既不推 `approval.*` 也不推重拉；自由文本作答收卡推 `approval.resolved` + 重拉；`sidechat` 不推 `approval.*` 但推重拉；`archived` 全静默。
- 一致性面同步：`test/conformance/capability.anchors.test.ts` / `capability.conformance.test.ts` 的 antigravity 提问锚点改为动态读取 `requestId`（不再钉字面 `elicitation-1:0`）。

### 54.5 验证与待实测

- 定向 `npx vitest run`（串行）**10 文件 / 263 例全绿**；`npx vitest run test/conformance/capability.anchors.test.ts -t "antigravity"` **13 例全绿**；`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）**exit 0**；涉改 7 文件 `oxlint` **0 error**（全仓 `npm run lint` 只在另两个无关文件报基线外既定违规）。按契约 417 **未跑全量**。
- **待用户实测**：桌面与手机都更新到本次构建 → 打开一个曾提问过的 Antigravity 会话（或在提问后重启客户端再恢复该会话）→ 让模型再 `ask_question`：两端都应弹出新卡；在手机端选一项或填 `Other:` 提交：当前回合消息流内**立即**出现「AI 提问 + 作答」回显卡，历史回合的旧提问卡内容不变。

### 行为口诀

**「提问卡的 id 不许按本代重数 —— 换一代就得换一个号；答案落盘了必须主动喊手机重拉，别等下一次工具行」**。
