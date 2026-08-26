# 4.50 手机端会话标题操作菜单 + 重命名

> 2026-08-25 追加：手机端（mobile/ PWA）会话详情页头部新增「⋯」操作菜单，首项「重命名对话」与桌面 `ChatView` 同款能力（`chatStore.renameSession` → `ipc session:rename` → `SessionManager.rename` → `touch` → `listChanged`）。其他桌面 ⋯ 菜单项是否迁手机端的评估见文末。

## 背景：手机端原本没有「标题操作」入口

桌面 `ChatView` 会话顶栏标题右侧 ⋯ 菜单承载了 9 项会话级动作（重命名 / 权限模式 / Plan / 模型 / 思考深度 / 固定 / 工作区 / 导出 / 归档），手机端 `SessionPage` 头部此前只有 `← 返回 / StatusBadge / 标题文本 / busy 指示`，无任何会话级操作入口：

- 归档只能通过侧栏 `HomePage` 列表左滑手势（已实现）—— 但若用户在详情页想改名/换模型/开 Plan / 拆工作区等，只能回桌面
- 标题文本是只读 `truncate` 渲染，连「我想看看这个会话叫什么」之外的任何元信息调整都无路

属「会话级动作只按『桌面拥有』规划、手机端只规划了会话级动作里的归档一项」的功能设计遗漏收口——归档是「侧栏也能做才迁手机」的简单动作，其他动作此前被认为「手机上没必要」未规划。

本轮先把最常用的「重命名」迁过来（用户首提：改名/标注/写摘要），其他 8 项的迁移动机/成本/留桌面意图见文末「迁移评估」。

## 落地

### 1. 主进程新增 `session.rename` RPC

`src/main/remote/rpcHandler.ts:570-583`

```ts
private sessionRename(params: Record<string, unknown>): Record<string, never> {
  const sessions = this.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const title = str(params.title, 'title', 200).trim();
  if (!title) throw new RemoteError(-32602, 'invalid_params: title');
  if (title.length > 80) throw new RemoteError(-32602, 'invalid_params: title too long');
  sessions.rename(meta.id, title);
  return {};
}
```

设计决策：

- **不拦 busy**：与桌面 `chatStore.renameSession` 同口径。改名只改 `meta.title` 展示态，与引擎回合无任何冲突；拦 busy 会让用户在回合进行中无法改名（典型场景：长任务跑着，用户想先把会话标题改成"等会看"），属于误防护。
- **不走 `pushRuntime`**：改名不影响 `runtimeBySession`（模型/思考深度/Plan 等），无需回推。
- **80 字硬上限**：与手机端 input `maxLength={80}` 双向夹紧；桌面 IPC 端无此上限（依赖调用方自约束，mobile 这条 RPC 作为对外契约自带校验，与桌面保持向后兼容）。
- **空串拒收**：trim 后空字符串抛 `-32602 invalid_params: title`，与桌面 `autoTitleSession` 的 `fallback.trim()` 隐式约束同语义。
- **复用 `SessionManager.rename`**：只改 `meta.title` + `touch(meta)` → `persistMetas` → `onMetasChanged` 触发 `session.listChanged` 事件，手机端 `handleEvent('session.listChanged')` 自动 `refreshAll()` 列表+详情同步更新（与手机端已有的列表收口同路径，无需新增推送通道）。
- **可见性守卫 `requireRemoteSession`**：复用既有 helper，归档会话对手机不可见，rename 也直接走守卫；归档会话的 rename 入口在 UI 层就禁了（菜单项不存在），服务端再守一道是双保险。

### 2. 手机端 `remoteStore` 新增 `renameSession` action

`mobile/src/store/remoteStore.ts:199-208`

```ts
renameSession: async (sessionId, title) => {
  // 乐观更新：列表与详情页标题即时生效；服务端 listChanged 推送随后对账。
  set({ sessions: get().sessions.map((s) => (s.id === sessionId ? { ...s, title } : s)) });
  try {
    await client.call('session.rename', { sessionId, title });
  } catch {
    get().showToast('重命名失败');
    void get().refreshSessions(); // 回滚乐观更新并与桌面对齐
  }
},
```

设计决策（与已有 `archiveSession` 同口径）：

- **乐观更新先行动画**：store 先把 sessions 列表里那条的 title 改掉，详情页标题（订阅同一份 store）即时更新；RPC 异步在后台执行。
- **失败回滚 + 提示**：RPC 抛错一律 toast「重命名失败」+ `refreshSessions()` 重拉列表，桌面真实态（含可能已被另一端改过的 title）覆盖本地乐观值。归档的失败还区分了 4009 busy（手机端不让归档进行中会话），rename 因为不拦 busy 不存在 4009 分支。
- **不入 `messagesInvalidated` / `metaBySession` 等**：只动 `sessions` 列表字段；详情页与列表页都从同一份 `sessions` 数组取 title，store 改一处两处同步。

### 3. SessionPage 头部 ⋯ 菜单 + 重命名编辑弹层

`mobile/src/pages/SessionPage.tsx`：

- **状态机（4 个 state + 1 ref）**：
  - `showTitleMenu: boolean` — ⋯ 菜单开合
  - `showRename: boolean` — 重命名编辑弹层开合
  - `renameDraft: string` — 编辑草稿
  - `renaming: boolean` — RPC in-flight 状态
  - `renameInputRef: useRef<HTMLInputElement>` — 打开弹层后聚焦 + `select()` 全文

- **头部新增「⋯」按钮**（`SessionPage.tsx:891-898`）：紧跟 busy 指示之后、紧贴右缘，`shrink-0 rounded-lg px-2 py-1 text-[15px] leading-none` + `color: var(--ink-faint)`，与桌面 ⋯ 按钮的视觉重量对齐。

- **「对话操作」底部弹层**（`SessionPage.tsx:1254-1274`）：复用与「引擎选择确认弹窗」同款 `fixed inset-0 z-40 flex items-end justify-center bg-black/40 px-6 pb-10` 容器（`onClick={setShowTitleMenu(false)}` 关闭 + 内层 `e.stopPropagation()` 防穿透）。卡片内先显当前标题（`truncate` 截断），下方「✏️ 重命名对话」按钮 + 右侧「同步桌面」小字副标（标注双向同步、与桌面 ChatView ⋯ 同款入口）。点该项：关菜单 + 写草稿 + 开编辑弹层 + `setTimeout(60ms)` 后 `select()` 全文（iOS 软键盘展开到 input 真正获得焦点之间有几帧延迟，直接 select 会落在 0 字符处；与桌面 `OpencodeModelPicker` 等弹层聚焦同款小延时）。

- **「重命名对话」编辑弹层**（`SessionPage.tsx:1276-1325`）：编辑类弹窗规范——**禁 click-outside 关闭**（`onClick` 不挂遮罩关闭，只走取消/确定），与 2026-08-21 设置页费率弹窗 + WebDebugDrawer 收口同款（`AGENTS.md` 弹窗点击外部关闭策略）。input 元素 `maxLength={80}` + `autoFocus` + `outline-none` + 主题色边框；底部「最长 80 字；桌面端会话列表同步更新。」提示文案（中文化、桌面用户也能读懂；未来扩到 10 键 i18n 时一并出 en）；右下「取消 / 确定」按钮，确定按钮在 `renaming` 或 `trim` 空时禁用 + 显 BrandSpinner「保存中…」。

- **`submitRename` handler**（`SessionPage.tsx:391-403`）：`trim → 非空 + !renaming → setRenaming(true) → renameSession(sessionId, next) → 成功关弹层 + toast「已重命名」→ finally setRenaming(false)`。入参校验放在 handler 与 store action 两层（前端防误操作、RPC 端防越界）。

### 4. 端到端数据流

```
用户点 ⋯ → 菜单弹层
  → 点「重命名对话」
  → setRenameDraft(session.title) + 60ms 后 select 全文
  → 用户编辑（input maxLength=80 + keydown Enter 提交）
  → submitRename
  → remoteStore.renameSession(sessionId, next)
    → 乐观更新 sessions 列表（UI 即时刷新）
    → client.call('session.rename', { sessionId, title })
      → relay WSS
      → main rpcHandler.sessionRename
        → 校验（requireRemoteSession + 非空 + ≤80）
        → sessions.rename(meta.id, title)
          → meta.title = title
          → touch(meta) → persistMetas → onMetasChanged
            → listChangedTimer 防抖 200ms
              → pushListChanged → 广播 session.listChanged 事件
        → log.info
      → 返回 {}
    → 后续 listChanged 事件回手机
      → handleEvent('session.listChanged')
        → refreshAll()（与归档/创建等列表变更同路径）
          → set({ sessions, ... }) 覆盖（与乐观值一致时 no-op）
  → 成功关弹层 + toast「已重命名」
```

## 验证

- `npm run typecheck`（桌面 `tsconfig.node.json` + `tsconfig.web.json`）双配置零诊断
- `npx tsc --noEmit -p tsconfig.json`（手机端）零错误
- 端到端：真机/模拟器跑 PWA → 详情页点 ⋯ → 重命名 → 桌面端 `SessionUsageChip` 顶栏标题 + 侧栏 `SessionRow` 列表标题同步更新（无刷新、无事件漏推）

## 与桌面 `chatStore.renameSession` 的契约对齐

| 维度 | 桌面 | 手机 |
|---|---|---|
| IPC/RPC 名 | `ipc session:rename` | `rpc session.rename` |
| 入口 | `window.cyberslots.sessionRename(id, title)` | `client.call('session.rename', { sessionId, title })` |
| busy 拦截 | 不拦 | 不拦（与桌面同口径） |
| 空串 | 由调用方负责（chatStore 不 trim） | RPC 层 trim + 拒空（多一道防线） |
| 长度上限 | 无（依赖 UI `maxLength`） | 80 字（与手机 input `maxLength` 双向夹紧） |
| 乐观更新 | store 即时改 sessions 列表 | store 即时改 sessions 列表（同） |
| 失败回滚 | UI 不专门提示（依赖 ErrorBoundary + 主进程 log） | toast + refreshSessions |
| 持久化 | `SessionManager.rename` → touch → persistMetas | 同（同一条主进程方法） |
| 推送链路 | `onMetasChanged` 触发 IPC `session.meta` patch | `onMetasChanged` 触发 WSS `session.listChanged` 事件 → 整页 refetch |

## 迁移评估：桌面 ChatView ⋯ 9 项在手机端的成本/取舍

| 桌面 ⋯ 菜单项 | 迁手机评估 |
|---|---|
| 归档 | ✅ **已迁**（侧栏左滑手势） |
| 重命名 | ✅ **本轮新迁**（头部 ⋯ 菜单首项） |
| 权限模式（default/auto/yolo） | ✅ 已有，隐藏在头部「更多」菜单里通过 setMode（标题区域外另有 setMode 入口：待核对是否就是头部 ⋯ 菜单） |
| Plan 模式 | ✅ 已有（`runtime.modes.planMode` 走 `session.setPlanMode`，头部 ⋯ 菜单里） |
| 模型选择 | ⭐ 桌面 `ModelPicker` 走 `session.setModel`；手机 `OpencodeModelPicker` 也有 `session.setModel` 入口。**实际已可用**（入口在已有的 ＋ 按钮菜单，未必需要 ⋯ 菜单再加） |
| 思考深度 | ⭐ 已有（`session.setEffort`），同上 |
| 固定/取消固定 | **未迁**。手机端 `SessionSummary` 投影已带 `pinned` 字段，差一个 `session.setPin` RPC + 菜单项，**下一个低成本迁移候选**——协议投影/列表收口/失败回滚链路均与本轮 `renameSession` 同构，可一晚同构复用。 |
| 工作区管理 | ✅ 已有（work 会话 ＋ 菜单「管理本会话工作区」） |
| 创建分支（fork） | ✅ 已有（头部 ⋯ 菜单的「分叉到…」走 `session.forkToEngine`） |
| 导出 Markdown | 不迁：需经 relay 加文件下载通道（手机端 PWA 直接 `Blob + URL.createObjectURL` 可降级做但缺后台下载目录管理），复杂度收益比低。 |
| 还原归档 / 彻底删除 | **留桌面**：归档会话对手机不可见（生命周期动作有意为之），还原/彻底删除走桌面归档页更稳。 |

本轮先把 1 项（重命名）迁过来——它是用户首次点名的痛点；下轮 `session.setPin` 值得一并迁（成本与本轮同构，能让手机端「我的收藏」「重要会话」入口真正可用）。其它 ⋯ 菜单项目前看均有同款可达入口或已不在手机端目标场景内。

## 文件清单

- `src/main/remote/rpcHandler.ts`（新增 `sessionRename` 路由 + 处理函数，约 15 行）
- `mobile/src/store/remoteStore.ts`（新增 `renameSession` action + 类型签名，约 11 行）
- `mobile/src/pages/SessionPage.tsx`（4 个 state + 1 ref + 头部按钮 + 标题菜单 + 编辑弹层 + submitRename handler，约 95 行）

## 已知限制

- **80 字上限仅 RPC 层**：桌面 IPC 端无此上限；如未来桌面也接入 80 字规范需修改 `src/main/ipc.ts` 的 `session:rename` handler。
- **乐观更新失败回滚靠整页 refetch**：极端场景下（用户在手机改完切到桌面，桌面又改了，RPC 慢返回），`refreshSessions` 拉到的可能是桌面最新值而不是回滚——这是「乐观更新+服务端最终态收敛」模型的固有行为，不算 bug。
- **归档会话无法重命名**：UI 层菜单项不显示（菜单本身就是空架），服务端 `requireRemoteSession` 会拒。归档会话要走还原归档才能改名，与设计口径一致。
