# 4.115 会话锁定保护与置顶对话跨端对齐（锁定防误归档 · 主进程兜底与 4011 错误码 · 移动端 PinnedGroup 置顶区块 · 跨端 setPinned/setLocked 协议对齐 · 置顶文案统一）

> 2026-08-29 落地 · 建立完整的会话锁定保护机制与跨端置顶对话体验闭环：会话持久化 `locked` 状态，锁定后桌面端与移动端全面禁用/拦截归档（悬浮与滑动 Toast 提示「对话已锁定，请先解锁后再归档」），批量归档自动跳过锁定会话，主进程与远程 RPC 统一硬拦截（4011 错误码 + 乐观回滚）；移动端会话菜单新增「置顶/取消置顶」与「锁定/解锁」，首页新增顶部独立 `PinnedGroup` 置顶区块，卡片与详情页展示 📌/🔒 徽标；跨端文案统一从「固定对话」规范为「置顶对话 / 取消置顶」。功能设计补齐与跨端体验收口（与 §4.1 会话侧栏、§4.3 对话流、§4.53 移动端远程控制、§4.71 移动端左滑归档、§4.91 移动端会话菜单同源）。

## 1. 背景与根因

用户在日常使用桌面端与手机端时，有保护重要工作会话防止手滑误归档的诉求；同时跨端使用时发现若干设计不一致与功能缺失：
1. **重要会话缺乏防误归档保护机制**：此前会话仅支持归档/删除，用户在侧栏快速整理或批量归档时，极易误触归档核心会话；且移动端 SessionCard 左滑手势容易在快速滑动时误触发归档；
2. **移动端缺失置顶与锁定操作入口**：桌面端此前支持固定会话，但移动端会话操作菜单（`titleMenu`）缺少置顶与锁定控制，手机端无法调整置顶状态；
3. **移动端首页置顶会话未独立分区**：桌面侧栏有独立的「置顶对话」分组并排在最前，而手机端首页此前所有会话混排在 Project/Chat 分组中，置顶会话无法一眼定位；
4. **文案命名不一致**：桌面端早期称为「固定对话 / 取消固定」，而移动端与国际化习惯普遍使用「置顶对话 / Pin chat」，命名体系存在割裂；
5. **远程归档缺乏锁定防护与状态回环**：手机端左滑归档或直接调用 RPC 时，若桌面端会话处于锁定状态，缺少专门的错误码拦截与前端 Toast 提示。

属「会话生命周期管理只规划了置顶与归档、未按『锁定保护防误操作 + 主进程与 RPC 拦截硬防线 + 移动端置顶独立分区 + 跨端文案统一』规划」的功能设计补齐与双端一致性收口。

## 2. 核心设计与数据模型

### 2.1 会话元数据扩展（`src/shared/types.ts`）

`SessionMeta` 新增持久化字段：
```ts
export interface SessionMeta {
  // ...
  pinned?: boolean;
  locked?: boolean;
}
```
- `locked` 默认为 `false`；旧数据启动或反序列化时自动按 `false` 迁移兼容；
- `SessionManager.createSession` 与 `fork` 初始化时显式赋予 `locked: false`。

### 2.2 跨端协议与投影对齐（`src/shared/remote.ts` / `mobile/src/rpc/protocol.ts` / `src/main/remote/settingsProjection.ts`）

- `SafeSessionMeta` 与 `SessionSummary` 同步扩展 `locked?: boolean`；
- `toSummary` 投影方法中返回 `locked: !meta.locked`，确保手机端建立权威同步；
- 远程 RPC 新增方法契约：
  - `session.setPinned`: `{ sessionId: string, pinned: boolean } -> void`
  - `session.setLocked`: `{ sessionId: string, locked: boolean } -> void`
- 远程错误码扩展：新增 `4011` 代表会话已锁定（禁止归档等受限操作）。

## 3. 桌面端落地细节

### 3.1 会话标题菜单（`src/renderer/src/components/ChatView.tsx`）

- 标题栏 `⋯` 操作菜单在「置顶对话」下方新增锁定控制项：
  - 未锁定状态：展示 🔒 **锁定对话**（`lockChat`）
  - 已锁定状态：展示 🔓 **解锁对话**（`unlockChat`）
- 锁定态归档防护：
  - 会话处于锁定状态时（`meta.locked`），菜单中的「归档对话」项自动 `disabled`，悬浮提示「对话已锁定，请先解锁后再归档」（`archiveBlockedLocked`）。

### 3.2 侧栏与批量归档守卫（`src/renderer/src/components/Sidebar.tsx`）

- **行内归档按钮禁用**：侧栏会话行悬浮的归档按钮对锁定会话置灰并禁用，hover tooltip 展示 `archiveBlockedLocked` 提示；
- **批量归档自动跳过**：Workspace/Project 组头的「归档全部对话」（`useArchiveAll`）自动跳过已锁定会话，将其计入跳过数（`skipped`）并在执行完成汇总中提示；
- **文案统一**：侧栏与全局 i18n 统一从「固定对话 / 取消固定」规范为「置顶对话 / 取消置顶」（`pinChat` / `unpinChat` / `pinnedChats`）。

### 3.3 主进程防穿透守卫（`src/main/engine/SessionManager.ts`）

- `SessionManager.setLocked(id, locked)`：更新 `meta.locked`、触发 `touch(meta)`、调用 `persistMetas()` 并通过 `session.meta` 广播 patch；
- `SessionManager.setArchived(id, archived)`：增加硬守卫 `if (archived && meta.locked) return;`，防止任何绕过前端 UI 的非法调用将锁定会话归档。

## 4. 移动端落地细节

### 4.1 会话详情页操作菜单（`mobile/src/pages/SessionPage.tsx`）

- 标题栏右侧 `⋯` 菜单新增两项操作（纯左对齐无右侧小字，符合 §4.91 规范）：
  - **📌 置顶对话 / 取消置顶**：点击调用 `setSessionPinned(sessionId, !pinned)`，触发 RPC `session.setPinned` 并本地乐观置态；
  - **🔒 锁定对话 / 解锁对话**：点击调用 `setSessionLocked(sessionId, !locked)`，触发 RPC `session.setLocked` 并本地乐观置态；
- 标题旁展示 📌 与 🔒 徽标，直观识别当前会话状态。

### 4.2 会话列表卡左滑归档拦截（`mobile/src/components/SessionCard.tsx`）

- **手势拦截**：当 `session.locked` 为 true 时，用户左滑卡片超过阈值松手，不会触发归档，而是自动弹回并弹出 Toast「对话已锁定，请先解锁后再归档」（`archiveLockedToast`）；
- **视觉感知**：滑动露出的背景圆形圆钮切换为 🔒 锁图标（代替归档箱图标），标签切换为「已锁定」；
- **列表徽标**：会话卡片标题右侧展示 📌 置顶 与 🔒 锁定状态小图标。

### 4.3 首页顶部置顶会话专属区块（`mobile/src/pages/HomePage.tsx`）

- 首页将会话列表拆分为 `pinnedSessions`（置顶会话）与 `regularSessions`（常规会话）；
- 新增 `PinnedGroup` 组件：置顶会话从 Project/Chat 分组中提出，始终固定显示在首页列表最上方；
- 头部显示 📌「置顶对话」与数量徽标，组内卡片同样支持点击打开与左滑交互；普通分组只展示非置顶常规会话，彻底消除信息混乱。

### 4.4 远程 RPC 错误码回退与乐观回滚（`src/main/remote/rpcHandler.ts` / `mobile/src/store/remoteStore.ts`）

- 主进程 `session.setArchived` RPC 接收到锁定会话归档请求时，抛出 `new RemoteError(4011, 'locked')`；
- 移动端 `archiveSession` 在捕获到 `code === 4011` 时，弹出 Toast「对话已锁定，请先解锁后再归档」，并立即通过 `refreshSessions()` 触发列表对账回滚乐观移除。

## 5. 跨端行为与契约对齐

| 维度 | 桌面端 | 移动端 |
|---|---|---|
| 锁定入口 | ChatView 标题栏 `⋯` 菜单（🔒 锁定 / 🔓 解锁） | SessionPage 标题栏 `⋯` 菜单（🔒 锁定 / 🔓 解锁） |
| 置顶入口 | 侧栏/标题栏 `⋯` 菜单（📌 置顶 / 取消置顶） | SessionPage 标题栏 `⋯` 菜单（📌 置顶 / 取消置顶） |
| 状态展示 | 侧栏「置顶对话」独立折叠组 | 首页顶部「置顶对话」独立区块 + 卡片/标题 📌/🔒 徽标 |
| 单会话归档拦截 | 菜单与侧栏行内按钮禁用 + 悬浮提示 | 左滑手势拦截 + 滑动背景显 🔒 + Toast 提示 |
| 批量归档处理 | `useArchiveAll` 自动跳过锁定会话 | 不涉及批量归档 |
| 主进程/RPC 底层防线 | `SessionManager.setArchived` 硬拦截 | RPC 抛出 4011 错误码，移动端回滚并 Toast |

## 6. 验证

1. **类型检查与构建**：
   - 桌面端：`npm run typecheck:web`（含 hooks-guard 162 文件）与 `npm run typecheck:node` 零错误通过；
   - 移动端：`cd mobile && npm exec tsc -- --noEmit -p tsconfig.json` 与 `npm --prefix mobile run build` 零错误通过；
   - 生产打包：桌面端 `npm run build` 成功。
2. **自动化单测套件**：
   - `npx vitest run mobile/src/components/SessionCard.swipe.test.tsx` 4/4 通过；
   - `npx vitest run src/main/engine/SessionManager.checkpoint.test.ts src/main/engine/SessionManager.remoteQueue.test.ts src/main/engine/SessionManager.undo.test.ts` 全部 PASS。
3. **真实交互验证**：
   - 桌面端锁定会话后，侧栏与标题栏归档按钮立即禁用且提示文案正确；解锁后恢复正常归档；
   - 手机端会话菜单可平滑切换置顶与锁定，首页顶部 PinnedGroup 实时响应；
   - 手机端锁定会话左滑显示锁图标并 Toast 提示，会话不会被误归档。

## 7. 改动文件清单

- `src/shared/types.ts`（`SessionMeta` 扩展 `locked?: boolean`）
- `src/shared/ipc.ts`（新增 `IPC.sessionSetLocked` 与接口定义）
- `src/preload/index.ts`（暴露 `sessionSetLocked` API）
- `src/main/ipc.ts`（注册 `sessionSetLocked` handler）
- `src/main/engine/SessionManager.ts`（`setLocked` 实现、`createSession`/`fork` 初始化、`setArchived` 锁定硬拦截）
- `src/shared/remote.ts`（`SafeSessionMeta` / `SessionSummary` 扩展 `locked`）
- `src/main/remote/settingsProjection.ts`（`toSummary` 包含 `locked` 状态）
- `src/main/remote/rpcHandler.ts`（注册 `session.setPinned` / `session.setLocked` RPC，`session.setArchived` 拦截锁定并回 4011）
- `mobile/src/rpc/protocol.ts`（`SessionSummary` 扩展 `locked`，`ClientMethods` 注册 setPinned/setLocked）
- `mobile/src/store/remoteStore.ts`（`setSessionPinned` / `setSessionLocked` action，`archiveSession` 4011 错误处理与回滚）
- `mobile/src/components/SessionCard.tsx`（左滑锁定拦截、锁图标与标签、📌/🔒 徽标）
- `mobile/src/pages/SessionPage.tsx`（标题栏菜单新增置顶与锁定操作、标题旁 📌/🔒 徽标）
- `mobile/src/pages/HomePage.tsx`（首页顶部 `PinnedGroup` 置顶专属区块）
- `src/renderer/src/i18n.ts`（文案规范为置顶对话/锁定对话，新增锁定与解锁相关中英文词条）
- `src/renderer/src/store/chatStore.ts`（`lockSession` action，`archiveSession` 锁定拦截）
- `src/renderer/src/components/ChatView.tsx`（标题菜单新增锁定/解锁，锁定禁用归档）
- `src/renderer/src/components/Sidebar.tsx`（侧栏锁定禁用归档，批量归档跳过锁定，置顶文案统一）
- `docs/远程控制实施规格.md`（补充 4011 错误码及 session.setPinned/setLocked 说明）

> [← 返回总览](../index.md)
