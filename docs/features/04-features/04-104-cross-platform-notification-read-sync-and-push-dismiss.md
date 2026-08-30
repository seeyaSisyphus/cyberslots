# 4.104 跨端通知中心与系统通知栏全链路已读同步与对账

> 2026-08-29 落地 · 跨端通知中心与系统通知栏全链路已读同步与对账：桌面主进程 `NotificationCenter` 作为唯一权威源（SSOT）；全业务源头操作（进会话查看、审批卡处理、归档/删除会话）触发精准已读；question 通知深度绑定 `requestId` 实现单卡审批精准消除；手机端 Service Worker 系统通知栏（OS Web Push）与应用内已读状态自动对账即时销毁（`pushDismiss`）；恢复桌面审批 tap 监听保障双端审批流实时协同。

---

## 背景与根因

在多端协作（桌面端与 Mobile PWA 远程控制）场景下，用户频繁在手机端与桌面端之间切换查看会话、处理审批和接收任务完成/错误通知。此前通知系统存在以下链路割裂与状态残留问题：

1. **源头消费与通知状态脱节（未读红点残留）**：
   - 用户在手机端直接点进会话查看详情（未从通知列表点入），或者桌面端在会话内已阅读消息，通知中心不会自动标记已读；
   - 用户在审批流卡片（`approval.respond`）或会话内完成审批后，通知中心里的对应 `question` 通知依然保持未读；
   - 会话被归档或删除后，关联的通知仍然留在通知中心且由于会话不存在而无法跳转；
2. **提问通知（question）缺乏唯一标识关联**：
   - `NotificationCenterItem` 此前仅包含 `sessionId` 与 `kind`，缺少对应 `permission.request` 的 `requestId`；同一会话内存在多次提问审批时，无法做到单卡审批精准置已读；
3. **手机系统通知栏（OS Web Push）滞留堆积**：
   - 手机系统通知（Web Push 弹出的原生通知）在用户于应用内处理或在桌面端已读后，仍然常驻于手机顶部通知栏，必须用户手动下拉一条条滑掉；
4. **桌面审批事件 tap 监听遗漏**：
   - 桌面端引擎触发的审批事件在主进程初始化阶段未正确挂载 tap 监听，导致桌面发起的审批卡无法实时推送至手机端审批列表。

### 黄金判据：功能设计遗漏与跨端闭环收口
上述问题属于「通知系统只按单端单点点击置已读规划，未按『桌面通知中心 SSOT 权威源 + 业务源头消费自动置已读 + question 关联 requestId 精准消除 + OS 系统通知栏双向自动对账销毁』规划」的功能设计遗漏与跨端闭环收口。

---

## 架构与数据流

```mermaid
sequenceDiagram
    autonumber
    participant Mobile as 手机 PWA (页面 / SW)
    participant DesktopMain as 桌面主进程 (SessionManager / rpcHandler)
    participant NotifCenter as 桌面 NotificationCenter (SSOT)
    participant Renderer as 桌面渲染层 (ChatView / NotificationCenterButton)
    participant OS as 手机系统通知栏 (Web Push)

    Note over Mobile,Renderer: 场景 A：源头消费自动已读（进会话 / 审批 / 归档）
    Mobile->>DesktopMain: session.markRead / approval.respond (requestId)
    DesktopMain->>NotifCenter: markReadForSession / markReadForRequest(requestId)
    NotifCenter->>NotifCenter: 更新 notifications.json 台账 (read=true)
    NotifCenter->>Renderer: IPC notificationCenterPush 全量广播
    NotifCenter->>Mobile: RPC notification.updated 全量广播

    Note over Mobile,OS: 场景 B：手机系统通知栏自动对账销毁 (pushDismiss)
    Mobile->>Mobile: 检测已读项变化 / approval.resolved
    Mobile->>OS: dismissPushNotifications([notifTag, approvalTag]) -> registration.getNotifications() 关闭
    Mobile->>OS: refreshAll 页面激活 -> reconcilePushNotifications 仅保留仍未读/仍待审项

    Note over DesktopMain,Mobile: 场景 C：桌面审批事件实时广播
    DesktopMain->>DesktopMain: Engine permission.request
    DesktopMain->>Mobile: sessions.engineEventTap 广播 approval.new
    DesktopMain->>NotifCenter: record 带上 requestId
```

---

## 核心设计与落地细节

### ① 桌面通知中心 SSOT 与精准置已读方法集（`src/main/notify/NotificationCenter.ts`）
- **数据结构扩展 `requestId`**：
  - `NotificationCenterItem` 与 `RecordInfo` 增加可选字段 `requestId?: string`，记录 question 对应的权限请求 ID；
- **核心置已读 API 扩充**：
  - `markReadForSession(sessionId)`：将指定会话关联的所有通知一次性置为已读；
  - `markReadForKind(sessionId, kind)`：将指定会话下特定类型的通知置为已读；
  - `markReadForRequest(sessionId, requestId)`：优先根据 `sessionId` 与 `requestId` 精准将匹配的 question 通知置为已读；若老数据无 `requestId`，则优雅兜底将该会话中第一条未读 question 标为已读；
  - 数据变更自动持久化至 `userData/notifications.json`，并立即向桌面渲染层（`IPC.notificationCenterPush`）和手机端广播最新全量通知快照。

### ② 全生命周期业务源头消费接线
- **进入会话 / 查看消息**：
  - 手机端 `SessionPage` 打开或切换会话时调用 `session.markRead`，RPC 处理函数同步调用 `notifications.markReadForSession(sessionId)`；
  - 桌面端 `ChatView` 切换会话或收到查看指令时，通过 `IPC.sessionMarkRead` 同步调用 `notificationCenter().markReadForSession(sessionId)`；
  - 双端页面停留期间（当前打开的会话），若收到新到达的通知事件，自动补发标已读操作，避免用户眼前的消息在通知栏残留未读。
- **审批完成与状态机终结**：
  - 手机端审批卡调用 `approval.respond` 时，主进程按 `requestId` 调用 `notifications.markReadForRequest(sessionId, requestId)`；即使遇到双端竞态已解决卡片，仍保证已读兜底；
  - 桌面端通过 `IPC.sessionAnswerPermission` 审批时，同步执行 `markReadForRequest`；
  - `SessionManager` 中 `permission.resolved`、`turn.ended`、`contextLost`、退出计划模式等状态变更时，自动调用 `markReadForRequest` 清理已失效的提问通知。
- **会话归档与删除**：
  - 桌面端与手机端执行会话归档（`sessionArchive` / `session.archive`）或删除（`sessionDelete` / `session.delete`）时，自动将该会话所有通知置为已读，彻底消除无法点击跳转的幽灵红点。

### ③ 手机系统通知栏（OS Web Push）自动对账销毁（`mobile/src/pushDismiss.ts`）
- **统一 Tag 命名规范（与桌面 WebPushService 严格对齐）**：
  - `pushTagsForNotification(item)`：生成 `notif:${kind}:${sessionId}` 格式的通知 Tag；
  - `approvalPushTag(requestId)`：生成 `approval:${requestId}` 格式的审批 Tag；
- **精准销毁与全量对账机制**：
  - `dismissPushNotifications(tags)`：获取当前 Service Worker 所有弹出的通知，匹配 Tag 并立即调用 `notification.close()`；
  - `reconcilePushNotifications(activeTags)`：页面重开、回前台或 `refreshAll` 时执行全量对账，系统通知栏中不在有效未读/未审批列表中的陈旧通知全部自动关闭。
- **Store 响应式驱动（`mobile/src/store/remoteStore.ts`）**：
  - `notification.updated` 到达时，对比未读状态，自动计算新变为已读的通知并批量关闭对应系统通知；
  - `approval.resolved` 到达时，立即关闭对应的 `approval:${requestId}` 系统通知。

### ④ 桌面端审批 Tap 监听恢复与协同保障（`src/main/remote/remoteService.ts` / `src/main/index.ts`）
- 恢复 `sessions.setEngineEventTap(...)` 审批事件接入，确保引擎内部发出的 `permission.request` 与 `permission.resolved` 无缝注入 `remoteService`；
- 手机端审批流列表（`approvals`）与桌面端弹窗即时双向同步。

---

## 改动文件清单

| 文件 | 职责 |
|---|---|
| `src/shared/types.ts` | `NotificationCenterItem` 扩展 `requestId` 字段 |
| `src/shared/remote.ts` / `mobile/src/rpc/protocol.ts` | `RemoteNotificationItem` 协议扩展 `requestId` |
| `src/main/notify/NotificationCenter.ts` | 增加 `markReadForSession` / `markReadForKind` / `markReadForRequest` API 与落库 |
| `src/main/notify.ts` | `NotifyOptions` 接入 `requestId` 并透传 |
| `src/main/engine/SessionManager.ts` | 提问通知带上 `requestId`；审批解决/回合结束自动清理通知 |
| `src/shared/ipc.ts` / `src/preload/index.ts` / `src/main/ipc.ts` | 桌面 IPC 增加 `sessionMarkRead` / `sessionAnswerPermission` 等已读联动 |
| `src/main/remote/rpcHandler.ts` | 远程 RPC `session.markRead` / `approval.respond` / `session.archive` 已读联动 |
| `src/main/remote/remoteService.ts` / `src/main/index.ts` | 恢复 `sessions.setEngineEventTap` 审批事件监听 |
| `mobile/src/pushDismiss.ts`（新增） | 手机端系统通知 Tag 解析与对账销毁引擎 |
| `mobile/src/pushDismiss.test.ts`（新增） | `pushDismiss` Tag 规则与对账单元测试 |
| `mobile/src/store/remoteStore.ts` | `refreshAll` 对账与推送事件自动销毁系统通知 |
| `mobile/src/components/NotificationCard.tsx` | 点击卡片本地乐观已读与 RPC 同步 |
| `src/renderer/src/components/ChatView.tsx` / `mobile/src/pages/SessionPage.tsx` | 会话详情停留期间新通知即时已读 |

---

## 验证

1. **单元测试保障**：
   - 运行新增 pushDismiss 专用测试：`npx vitest run mobile/src/pushDismiss.test.ts`（4 tests 全部 PASS）；
   - 运行全量单元测试：`npm test`（131 个测试文件，1254 个用例全部 PASS）；
2. **TypeScript 双配置与构建检查**：
   - 桌面端：`npm run typecheck:node` 与 `npm run typecheck:web` 零错误通过；
   - 移动端：`cd mobile && npx tsc --noEmit -p tsconfig.json` 零错误通过。

---

## 关联模块

- [04-27 应用内通知中心](04-27-notification-center.md)
- [04-94 Web Push 手机系统通知与双端推送订阅设备管理](04-94-web-push-mobile-notifications-and-device-manager.md)
- [04-53 手机 PWA 远程控制](04-53-mobile-pwa-remote-control.md)

> [← 返回总览](../index.md)
