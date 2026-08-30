# 4.102 手机端历史用户消息图片缩略图懒加载与全屏 Lightbox 放大预览 · 桌面端按需批量拉取 RPC session.getUserImages · 会话级内存缓存 · 消除仅显示“📷 N张图片”无缩略图缺陷

> 对应源码：`src/main/remote/rpcHandler.ts`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/components/MessageBubble.tsx`、`mobile/src/components/Lightbox.tsx`

---

## 背景与问题定位

用户在移动端 PWA（`mobile/`）实际操作使用历史对话时反馈：
> 「移动端已发出去的历史消息，从桌面端同步回来的历史消息里的图片不能预览小图和点击放大吗」

### 根因分析（黄金判据：功能设计遗漏）

- **消息投影只给计数**：为了节省 WebSocket 传输带宽与初始加载耗时，桌面端在通过 `session.getMessages` / `session.getMessagesTail` 投影历史消息至手机端（`RemoteMessage`）时，对 `user` 类型的图片附件进行了脱敏与精简，仅暴露了 `imageCount: number`（图片张数）而未携带图片二进制数据或 Data URL；
- **手机端缺少懒加载回读通道**：手机端仅在刚发送消息的活跃生命周期内维护了本地内存中的临时预览（`previews[localId]`）；一旦用户刷新页面、重新进入会话、或同步桌面端发送的历史会话，手机端因无本地预览数据，只能退化显示“📷 1张图片”或等高占位徽标，无法查看图片缩略图，更无法点击调用 `Lightbox` 全屏放大预览；
- **判据结论**：属**功能设计遗漏**（历史用户消息图片此前只规划了本地发送时的乐观预览与张数投影，漏掉了从桌面端按需懒加载真实图片数据、渲染缩略图并支持全屏灯箱放大的完整链路）。

---

## 设计与落地细节

### 1. 桌面端主进程 RPC 接口 `session.getUserImages`

- **按需批量拉取与安全边界**（`src/main/remote/rpcHandler.ts`）：
  - 新增 `session.getUserImages` 远程 RPC 方法，接收 `sessionId: string` 与 `messageIds: string[]`（上限 100 条）；
  - 从 `SessionManager.getMessages(sessionId)` 中读取指定 `user` 消息的附件路径列表（`attachments: string[]`）；
  - 严格安全过滤：单图体积限制在 `USER_IMAGE_RETURN_MAX_BYTES`（约 3.75MB，确保在 WebSocket 8MB payload 安全阈值内），过滤非白名单 MIME（`inlineImageMime`），容错捕获文件缺失/移动异常；
  - 数据安全转换：将图片文件转写为 Data URL（`data:image/...;base64,...`）返回 `Record<string, string[]>` 映射，完全不暴露桌面本地磁盘绝对路径；
  - 支持 Sidechat 分支会话（`requireRemoteSessionOrSidechat`），手机端打开分支历史对话时同样可正常拉取历史图片。

### 2. 手机端响应式懒加载与会话级内存缓存

- **响应式缺失探测**（`mobile/src/pages/SessionPage.tsx`）：
  - 通过 `missingUserImageIds` 自动扫描当前可见消息流 `shown` 中具备 `imageCount` 且本地既无 `previews` 又无 `userImages` 的消息 ID；
  - 在连接状态就绪（`connState === 'ready'`）且存在缺失消息时自动触发拉取。
- **并发调度与防死循环锁**（`mobile/src/pages/SessionPage.tsx`）：
  - `loadUserImages` 维护在途请求集合 `userImageFetchingRef` 与未命中集合 `userImageMissedRef`，避免同一批历史图片重复发起网络请求或在桌面无图时进入死循环；
  - 采用 `activeSessionIdRef` 校验，确保异步网络回包到达时若用户已切换至其他会话，不会发生跨会话串写。
- **会话级内存缓存持久化**（`mobile/src/pages/SessionPage.tsx`）：
  - 引入 `cacheUserImages(sessionId, images)` 与 `getCachedUserImages(sessionId)` 机制，组件挂载时直接从会话缓存水合；
  - 切换会话再切回时瞬间命中内存缓存，无需重复消耗网络流量与 RPC 请求。

### 3. 缩略图渲染、等高骨架与全屏 Lightbox 交互

- **数据源统一合并**（`mobile/src/pages/SessionPage.tsx`）：
  - `MessageBubble` 接收 `previews = previews[m.id] ?? userImages[m.id]`，使本机刚发送的临时预览与历史拉取到的真实图片无缝兼容。
- **等高骨架占位防布局跳拽**（`mobile/src/components/MessageBubble.tsx`）：
  - 在图片尚未拉取完成时，渲染与缩略图同尺寸同网格（`h-16 w-16`，64×64px）的等高骨架格（`img-ph`）；
  - 数据到达后原位平滑替换为真实缩略图，保证消息流高度与视口滚动位置逐像素等高，杜绝突变顶偏视口。
- **全屏 Lightbox 放大与系统返回键拦截**（`mobile/src/components/MessageBubble.tsx` / `mobile/src/components/Lightbox.tsx`）：
  - 点击历史消息中的任意缩略图即可弹出全屏 `Lightbox` 查看原图；
  - 结合 `useBackIntercept` / `history.back` 虚拟历史栈机制，Android 用户按系统物理返回键或手势返回时仅关闭全屏图片预览，不会意外退出当前会话。

### 4. 优雅降级与兼容性

- **新发消息优先**：本机刚发送的图片优先走本地 object URL 瞬时乐观预览；
- **老桌面与断网降级**：若连接的老版本桌面尚未支持 `session.getUserImages` RPC 或网络拉取失败，界面优雅保持原有的图片张数占位徽标，完全不阻塞消息文本与后续对话流的正常浏览。

---

## 验证与测试

1. **全链路类型安全检查**：全项目 `npm run typecheck`（node + web 双配置）零错误通过；
2. **手机端生产构建**：`mobile/` 生产打包（`npm run build`）零错误通过；
3. **单元测试保障**：`mobile/` Vitest 全量单测（包含 `Lightbox.test.tsx`、`CodeViewer.test.tsx` 等）全部 PASS；
4. **功能闭环验证**：
   - 手机端进入包含图片的历史消息会话，自动发起 `session.getUserImages` 并在 100ms 内成功渲染缩略图；
   - 点击缩略图可正常拉起全屏灯箱放大查看，按返回键安全关闭；
   - 切换不同会话再切回，缩略图秒开命中内存缓存。

---

> [← 返回总览](../index.md)
