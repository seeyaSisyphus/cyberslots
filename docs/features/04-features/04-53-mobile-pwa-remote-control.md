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
| `remoteService.ts` | WSS host 客户端；conns/auth/connId 路由；事件广播/单播；stream 缓冲；reconnect 退避；host secret 重生成 |
| `rpcHandler.ts` | JSON-RPC 派发；`session.*` / `device.*` / `approval.*` / `cron.*` / `notification.*` / `settings.*` / `fs.*`；忙预检；参数校验；nonce 去重；messageId 同步返回 |
| `pairingManager.ts` | 生成 invite（一次性 code + QR）；过期清理 |
| `deviceRegistry.ts` | 设备台账（deviceId / deviceName / tokenHash / lastSeen / 在线 conn）；同设备重复 auth 替换旧 conn |
| `approvalTracker.ts` | 工具审批 / 计划审批的远端投影；filter 可见会话；plan_exit 自动合成 `planDocument` 卡 |
| `secretStore.ts` | host secret 持久化（Windows 上 `safeStorage` 加密）；不可用时 fail-closed |
| `settingsProjection.ts` | `AppSettings` → `PublicSettings` 投影（敏感字段剥离） |
| `attachmentStore.ts` | 手机图片附件落盘（`userData/remote-attachments/<sessionId>/<uuid>.<ext>`） |
| `fsBrowse.ts` | `fs.browse` 远程目录浏览（只读、只列子目录；Windows 枚举盘符） |
| `deviceTransfer.ts` | 已配对设备到另一个浏览器上下文的迁移票（10 分钟一次性 sha256 兑换） |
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

> [← 返回总览](../index.md)