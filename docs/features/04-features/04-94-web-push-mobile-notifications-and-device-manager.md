# 4.94 Web Push 手机系统通知与双端推送订阅设备管理

> 2026-08-29 落地 · 手机 PWA 系统级后台通知（Web Push）与双端推送订阅设备管理体系：桌面端安全生成/持久化 VAPID 密钥（safeStorage 密文存储）并驱动 WebPushService，在通知中心入库与审批卡生成时自动向各浏览器推送端（Chrome FCM / iOS Safari APNs）投递系统级通知；手机端 Service Worker 监听 push 事件唤醒弹窗并在点击时精准定位会话；双端提供「推送订阅设备」卡片与管理组件，支持独立解除通知订阅且不影响设备配对。

---

## 背景与根因

用户在移动端使用 CyberSlots 远程协作时，当手机处于锁屏、PWA 处于后台或标签页被滑掉时，由于 WebSocket 处于断连或休眠状态，桌面端生成的长耗时任务完成提醒、AI 提问、敏感操作审批或定时任务触发无法实时触达用户，导致用户必须频繁手动切回手机查看进度。

### 黄金判据：功能设计补齐与设备管理收口
1. **PWA 系统级离线触达缺失（功能设计补齐）**：
   - 移动端 WebSocket 仅在页面前台活跃时保持连接，切后台或熄屏后系统自动挂起网络连接；
   - 解决：基于 W3C 标准 Web Push API 与 Service Worker 机制，由桌面端直连浏览器厂商推送网关（FCM / Apple Web Push / Mozilla Push Service），实现 PWA 离线/后台状态下被操作系统原生通知中心即时唤醒。
2. **推送订阅与设备配对解耦（功能设计遗漏收口）**：
   - 此前移动端在设置页关闭通知或用户有多台设备（手机/平板）时，桌面端缺乏单独关闭某台设备推送订阅的通道；
   - 解决：在桌面端与手机端同时提供「推送订阅设备」管理面板，展示所有已订阅推送的设备列表、推送网关主机与活跃状态，支持一键单独移除 Web Push 订阅且不撤销设备配对。

---

## 架构与数据流

```mermaid
sequenceDiagram
    autonumber
    participant Mobile as 手机 PWA (页面 / SW)
    participant Relay as 中继服务器 (Relay)
    participant Desktop as 桌面主进程 (WebPushService)
    participant Gateway as 浏览器推送网关 (FCM / APNs)
    participant OS as 手机系统通知中心

    Note over Mobile,Desktop: 1. 订阅注册阶段
    Mobile->>Desktop: push.config RPC（获取 VAPID 公钥）
    Mobile->>Mobile: 浏览器 pushManager.subscribe(vapidPublicKey)
    Mobile->>Desktop: push.register RPC（提交 endpoint 与 p256dh/auth 密钥）
    Desktop->>Desktop: safeStorage 加密持久化至 userData/webpush.json

    Note over Desktop,OS: 2. 事件触发与推送投递
    Desktop->>Desktop: NotificationCenter 新通知 / 审批卡 / 任务完成
    Desktop->>Gateway: webpush.sendNotification(AES-GCM 加密 payload)
    Gateway->>Mobile: 系统级推送包（唤醒 Service Worker）
    Mobile->>OS: sw.js 监听 push 事件 -> registration.showNotification()
    OS-->>Mobile: 用户点击系统通知 -> notificationclick 打开/激活 PWA 聚焦目标会话

    Note over Mobile,Desktop: 3. 推送订阅设备管理
    Desktop->>Desktop: remotePushList / remotePushRemove（管理订阅）
    Mobile->>Desktop: push.list / push.remove RPC（跨端查询与解绑）
```

---

## 落地细节

### ① 桌面端 Web Push 发送器（`src/main/remote/webPushService.ts`）
- **VAPID 密钥管理与安全存储**：
  - 首次启用或调用 `push.config` 时惰性生成标准 VAPID 密钥对；
  - 私钥采用 Electron `safeStorage` 系统级加密存储（Windows DPAPI / macOS Keychain / Linux Secret Service），绝不落地明文；
  - 持久化至 `userData/webpush.json`（独立于 `settings.json`），数据结构带版本号 `v: 1` 与字段消毒；
- **通知发送与死链自愈（`sendToAll` / `sendToDevice`）**：
  - 接收 `NotificationCenter` 的系统通知事件（`taskComplete` / `question` / `error` / `goal` / `cron`）与待审批请求；
  - 构建标准 Web Push Payload（包含 `id`、`title`、`body`、`tag`、`url`、`data.sessionId` 等元数据）；
  - 设置 `TTL = 300` 秒（5 分钟短命通知，契合即时处理场景）与 `urgency: 'high'`；
  - 自动捕获网关返回的 `404` 或 `410 Gone` 状态码，实时修剪已失效的订阅，防止无效请求堆积；
  - 日志严格脱敏：仅记录 endpoint 主机名（如 `fcm.googleapis.com`）与 HTTP 状态码，通知标题、正文与密钥绝不落盘；
- **订阅列表与脱敏视图（`list` / `remove`）**：
  - `list(devices)`：结合设备台账（`DeviceRegistry`）注入设备名（`deviceName`）与最近活跃时间（`lastSeenAt`），向前端返回脱敏的 `RemotePushDeviceView[]`，隐藏完整 endpoint 密钥句柄；
  - `remove(deviceId)`：精准移除指定设备的推送订阅，保留设备配对令牌。

### ② 远程 RPC 协议扩展（`src/main/remote/rpcHandler.ts` / `src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`）
- `push.config`：返回 `{ supported: boolean, publicKey: string }`；
- `push.register`：接收 `{ endpoint, keys: { p256dh, auth } }` 并绑定当前 `deviceId`；
- `push.unregister`：解除当前设备的推送订阅；
- `push.test`：向当前设备发送即时测试通知；
- `push.list`：获取所有已开启推送通知的设备脱敏列表；
- `push.remove`：按 `deviceId` 移除指定设备的推送订阅。

### ③ 移动端 Service Worker 与 Web Push 客户端（`mobile/public/sw.js` / `mobile/src/push.ts`）
- **Service Worker 后台唤醒与通知交互（`sw.js`）**：
  - 监听 `push` 事件解析 JSON payload，调用 `self.registration.showNotification(title, options)`；
  - 配置 `icon: '/favicon.ico'`、`badge: '/favicon.ico'`、`vibrate: [200, 100, 200]` 与 `tag` 聚合分组；
  - 监听 `notificationclick` 事件：点击后自动关闭通知卡片，通过 `clients.matchAll({ type: 'window' })` 寻找已打开的 PWA 窗口并 `client.focus()`，附带跳转目标会话路由（`./#session:<id>`）；无前台窗口时调用 `clients.openWindow(url)` 直接拉起应用；
- **推送客户端生命周期管理（`push.ts`）**：
  - 封装 `getPushState()` / `subscribePush()` / `unsubscribePush()` / `sendTestPush()`；
  - 检测浏览器 `serviceWorker` 与 `PushManager` 支持度及 `Notification.permission` 授权状态；
  - 支持 Base64 URL 公钥转 `Uint8Array` 传入 `pushManager.subscribe`；
  - 本地缓存 `cs_mobile_push_subscribed` 状态，异常断网时优雅降级。

### ④ 桌面端推送订阅设备管理卡片（`src/renderer/src/components/SettingsRemote.tsx`）
- 位于「设置 → 工具 → 远程连接」面板；
- 展示当前所有已订阅推送通知的设备列表：
  - 在线状态圆点（`120s` 内活跃高亮绿点，否则灰点）；
  - 设备名称与推送服务网关主机（如 `fcm.googleapis.com` / `web.push.apple.com`）；
  - 最近更新/活跃时间；
  - 「关闭通知」按钮（`<BellOff size={12} />`，带二次确认提示）；
- 顶部提供订阅数量徽标与手动刷新按钮；
- 接入 `BrandSpinner` 加载态与空状态提示。

### ⑤ 手机端推送设置与设备管理（`mobile/src/components/PushSettings.tsx` & `PushDeviceManager.tsx`）
- **`PushSettings.tsx`（本机系统通知开关）**：
  - 显示浏览器通知授权状态（已授权 / 已禁用 / 未授权）；
  - 提供开启/关闭通知主开关与「发送测试通知」按钮；
- **`PushDeviceManager.tsx`（跨设备推送管理）**：
  - 位于手机设置页「系统通知」下方；
  - 列出所有已开启系统通知的设备，当前设备自动高亮标注「本机」徽标；
  - 跨设备一键关闭指定设备的通知订阅；
  - 联动机制：当在列表中关闭本机订阅时，触发 `onChanged` 回调自动通知上方 `PushSettings` 重置订阅状态。


### ⑥ 手机端系统通知栏与应用内已读对账销毁（`mobile/src/pushDismiss.ts`，2026-08-29 收口，详见 [04-104](04-104-cross-platform-notification-read-sync-and-push-dismiss.md)）
- **Tag 契约对齐**：使用与桌面端 Web Push 相同的 tag 映射（`notif:${kind}:${sessionId}` 与 `approval:${requestId}`）；
- **即时自动销毁**：当 `notification.updated` 推送到达且某条通知转为已读、或 `approval.resolved` 到达时，自动调用 Service Worker 的 `registration.getNotifications()` 匹配 tag 并关闭系统通知栏中对应的原生通知，不再需要用户手动滑掉；
- **前台重连全量对账**：PWA 从后台唤醒或重新进入触发 `refreshAll` 时，执行 `reconcilePushNotifications`，仅保留仍未读与仍待审批的系统通知，清理离线期间已在其他端被消费的积压通知。
---

## 验证

1. **桌面主进程与远程模块单元测试**：
   - 运行 WebPush 专用测试：`npx vitest run src/main/remote/webPushService.test.ts`；
   - 运行远程模块全量测试：`npx vitest run src/main/remote`（8 个测试套件，28 个用例全部 PASS，覆盖 VAPID 生成、safeStorage 加密、订阅持久化与清理、管理视图脱敏、死链自愈与单发测试）；
2. **TypeScript 双配置与前端构建**：
   - 桌面端：`npm run typecheck`（node + web 双配置）零错误通过；
   - 桌面端构建：`npm run build` 全模块打包通过；
   - 移动端构建：`npm --prefix mobile run build`（Vite 生产构建）全模块打包通过。

---

## 关联模块

- [04-53 手机 PWA 远程控制主模块](04-53-mobile-pwa-remote-control.md)
- [04-10 设置面板](04-10-settings.md)
- [04-27 应用内通知中心](04-27-notification-center.md)
- [04-104 跨端通知中心与系统通知栏全链路已读同步与对账](04-104-cross-platform-notification-read-sync-and-push-dismiss.md)

> [← 返回总览](../index.md)
