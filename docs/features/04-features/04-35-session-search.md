# 4.35 全局会话搜索（跨会话检索标题 + 消息内容，Ctrl+F 跳转高亮，2026-08-12）

- **定位**：侧栏提供**跨全部会话**的全局搜索 —— 一次输入即检索所有会话的标题与消息正文内容，结果列表展示命中摘要（关键词高亮），点击/回车跳转到对应消息并闪烁高亮。此前用户只能按会话逐个翻看（或靠侧栏 Ctrl+F 浏览器查找只在当前 DOM 上命中），跨会话按内容定位历史回复需手工排查，属「历史会话内容检索能力」功能设计补充。
- **入口**：
  - 侧栏 SESSIONS 标题行右侧新增**搜索按钮**（🔍，`Search` 图标，accent 高亮表示活动态；与筛选 FilterMenu 并列，图标按钮 `p-1` + 父容器 `flex items-center` 对齐修正基线错位）
  - 全局快捷键 **`Ctrl+F`** 切换搜索面板（侧栏折叠时先展开；文件编辑器 CodeMirror 内 `Ctrl+F` 让位给编辑器自带搜索，`App.tsx` 键盘守卫 `el.closest('.cm-editor')` 过滤）
- **数据链路**：
  - IPC 通道 `sessionSearch`（`shared/ipc.ts` `SessionSearchRequest` / `SearchHit`）→ 主进程 `SessionManager.search()` → 渲染层 `SearchPanel` 消费
  - 主进程 `search()`：按 `updatedAt` 降序遍历（最近的优先），**两阶段匹配**——① 标题匹配：`meta.title.toLowerCase().includes(q)`，命中 `kind:'title'`；② 消息内容匹配：读各会话消息 JSONL 文件，`extractSearchText()` 提取各消息类型可搜索文本（user/text/thinking/error/system/tool_call/ask_user），命中 `kind:'content'` 并构造**前后各 ~30 字摘要** `snippet`；上限 `limit`（默认 50 条）双阶段共用消费
  - `preload/index.ts` 桥接 `sessionSearch`
- **UI 行为**（`SearchPanel.tsx`）：输入 250ms 防抖；搜索中 `BrandSpinner`；无结果空态「没有找到匹配结果」；结果列表每项 = 引擎图标 + 会话标题（`HighlightText` 关键词 `<mark>` accent 高亮）+ 匹配类型徽章（标题匹配 / 内容匹配），内容命中附带摘要行（`line-clamp-2`）；点击项 → `selectSession` 切到目标会话 + 设置 `searchHighlight`
- **键盘全程无鼠操作**：输入框自动聚焦；`↓/↑` 在结果间移动游标（`cursor` 归零 + 跟随滚动 `scrollIntoView({block:'nearest'})`）；`Enter` 打开当前游标项；IME 组合中（`isComposing`）方向键/回车让位输入法；`Esc` / ✕ 关闭面板
- **跳转高亮（导航层）**：`chatStore.searchHighlight`（sessionId + messageId + query + nonce 驱动重复点击）→ `ChatView` effect 定位目标 `[data-msg-id]` 元素 `scrollIntoView({block:'center'})` 并加 `search-flash` 类 → 2s `search-flash` CSS 脉冲动画（accent-soft 闪烁）后移除。**一次性信号收口（2026-08-20，ChatView.tsx 跳转高亮 effect）**——`searchHighlight` 按**一次性信号**处理：滚动闪烁成功即清（`消费即清`）、跨会话信号直接丢弃（`sessionId` 不匹配即清），否则信号残留会在「切到别的会话再切回」时重放旧锚点跳闪；水合可能分帧完成，目标节点未渲染时按梯度退避重试（`[200,300,500,800,1200]`，总窗口约 3s），超窗放弃并清信号；滚动成功时**刻意离开底部**（`stickToBottom.current=false` + `setAtBottom(false)`），阻止切会话的贴底 guard（500ms 强制贴底）把视图拽回底部。
- **侧栏面板切换**：搜索面板与会话列表为 `absolute` 叠层**交叉切换**（`usePaneSwap`）：进入面板立即上屏（`pane-in`），离开面板保留 `SWAP_MS` 播放收场动画（`pane-out` + `pointer-events-none`）后卸载，双向切换都有过渡；`sidebarSearchOpen` 存 chatStore（Ctrl+F 驱动），Esc 关闭
- **健全性**：`sidebarSearchOpen` 计入 `shortcuts.ts anyOverlayOpen` 覆盖层判定（搜索面板打开时其他裸键快捷键静默，不双重触发）
- **实现**：新增 `src/renderer/src/components/SearchPanel.tsx`（含 `HighlightText` 高亮组件）；改动 `src/shared/ipc.ts`（IPC 常量 + 类型）、`src/main/engine/SessionManager.ts`（`search()` / `extractSearchText()`）、`src/main/ipc.ts`（handler）、`src/preload/index.ts`（桥接）、`src/renderer/src/store/chatStore.ts`（`searchHighlight` / `sidebarSearchOpen`）、`src/renderer/src/components/Sidebar.tsx`（搜索按钮 + 面板切换）、`src/renderer/src/components/ChatView.tsx`（跳转高亮 effect）、`src/renderer/src/App.tsx` / `shortcuts.ts`（Ctrl+F 快捷键）、`src/renderer/src/styles/index.css`（`search-flash` 动画）、`src/renderer/src/components/SettingsView.tsx`（Ctrl+F 快捷键列表条目）、`src/renderer/src/i18n.ts`（zh/en 搜索文案 + `shortcutSearch`）
- **i18n**：`search` / `searchPlaceholder` / `searchNoResults` / `searchTitleMatch` / `searchContentMatch` / `shortcutSearch`（zh/en）
- **验证**：`npm run typecheck`（node + web 双配置）通过
- **跨端与归档范围限定（2026-09-04 补充）**：主进程 `SessionManager.search` 与远程 RPC `session.search` 扩展 `sessionIds?: string[]` 可选参数，手机端（`mobile/src/components/SearchSheet.tsx`）通过 `archivedOnly` 模式传入归档 sessionIds 集合，在服务端定向放行归档普通会话检索，详见 [04-53-mobile-pwa-remote-control.md](04-53-mobile-pwa-remote-control.md) 第 21 节。

> [← 返回总览](../index.md)
