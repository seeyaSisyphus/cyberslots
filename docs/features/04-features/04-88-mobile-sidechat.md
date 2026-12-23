# 4.88 手机端 sidechat（分支对话）支持 · 独立临时分支 · 跨端协议通道 · 全屏覆层与参数独立配置

> 2026-08-29 落地 · 手机端（PWA `mobile/`）完整支持 sidechat 分支对话功能：**① 跨端协议与共享护栏**（新建 `src/shared/sidechat.ts` 共享 `SIDECHAT_GUARD`；`rpcHandler.ts` 放宽 9 项基础会话 RPC 守卫放行 sidechat，新增 `sidechat.open` / `sidechat.close` RPC）；**② 事件推送放行与首页列表防污染**（`remoteService.ts` 引入 `isRemoteEventVisible` 放行 `stream`/`invalidate`/`turnEnded`/`runtime` 等实时事件，保持 `session.list` 与 `session.updated` 过滤防首页列表出现幻影条目）；**③ 移动端全屏覆盖层 SideChatOverlay**（`mobile/src/components/SideChatOverlay.tsx`，进出场动效 + 种子历史边界切片 + 迷你 Composer + 独立模型选择与思考深度切换 + 探活与优雅关闭）；**④ 会话页顶栏入口与国际化**（`SessionPage.tsx` 顶栏增加 `GitFork` 分支入口，补齐中英文多语言文案）。功能设计补齐与跨端能力同构（与 §4.08、§4.53 同源）。
>
> **2026-11-27 演进（最新态）**：全引擎取消 sidechat 只读隔离（`sidechatIsolation` 统一 `'none'`），分支继承父会话 `permissionMode`、可在底栏手动切换权限档；`SIDECHAT_GUARD` 不再注入，仅保留供历史落盘消息的加载期剥离（详见 [§4.08 「取消只读隔离」](04-08-sidechat.md)、契约 705）。下文 2026-08-29 的「只读硬隔离」描述已失效，仅作演进记录。


## 背景与设计决策

桌面端 sidechat 是挂载在 RightDock 标签栏的临时分支会话（底层为带 `sidechat: true` 标记的 fork 会话，具备独立模型/思考深度/上下文历史）。此前远程控制子系统出于「手机端只管理主会话」的初版假设，在共享层 `isRemoteVisible()` 和主进程 `requireRemoteSession()` 中对所有 `sidechat: true` 会话一律按「不存在」拦截，导致移动端完全无法查看或发起分支讨论。

当用户在移动端长会话中需要针对局部代码或方案进行临时推演、不希望污染主会话上下文时，缺乏分支入口。

经系统设计评审，确定落地原则：
1. **服务端幂等同父单分支**：`sidechat.open { parentId }` 服务端自动检索已存在的活分支，有则直接复用、无则自动 fork，保证每主会话在移动端维持单一分支动线；
2. **继承权限、不自带只读（2026-11-27 起）**：分支继承父会话 `permissionMode`，`planMode` 恒 `false`；手机 `SideChatOverlay` 底栏提供 `MobilePermissionTrigger` 就地切档（主进程 `session.setMode` 经 `requireRemoteSessionOrSidechat` 放行）。早期「Codex 分支自动开 Plan 沙箱 / Kimi & Opencode 前置 `SIDECHAT_GUARD`」已下线，常量只留历史消息剥离；
3. **首页列表防污染**：实时流式与执行事件对 sidechat 放行，但会话列表与摘要投影严格排除 sidechat，防止手机首页出现幻影会话；
4. **全屏沉浸式覆盖层**：移动端采用 `SideChatOverlay` 全屏浮层（见 `TerminalOverlay` 模式），只展示 fork 种子边界之后的新增对话，且允许独立切换分支模型与思考深度。

---

## 落地细节

### ① 共享护栏与协议扩展（`src/shared/sidechat.ts` / `src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`）

- **共享护栏（现为历史兼容常量）**（`src/shared/sidechat.ts`）：
  将原只读指令常量 `SIDECHAT_GUARD` 从桌面 `SideChatPanel.tsx` 提升至共享层，并提供 `sidechatNeedsGuard(engine)` 判定函数。**2026-11-27 起全引擎 `sidechatIsolation = 'none'`，该常量不再注入任何新消息，只由 `sessionPersistenceHelpers` 在加载期剥离历史落盘的前缀**（契约 309）：
  ```ts
  export const SIDECHAT_GUARD =
    '【只读分支约束】本消息来自只读 sidechat：只允许阅读文件与回答问题，禁止一切写入/编辑/执行命令/创建计划文件等有副作用操作，也不要进入任何 Plan 工作流，直接用文字作答。';

  export function sidechatNeedsGuard(engine: string): boolean {
    return sidechatIsolation(engine) === 'guard'; // 当前全引擎为 none → 恒 false
  }
  ```
- **放宽事件可见性**（`src/shared/remote.ts`）：
  新增 `isRemoteEventVisible(m)` 判定（`!m.archived && !m.raceId`，放行 `sidechat`），与主列表可见性 `isRemoteVisible` 解耦；新增 `SidechatOpenResult` 类型。

### ② 主进程 RPC 通道与服务层改造（`src/main/remote/rpcHandler.ts` / `src/main/remote/remoteService.ts`）

- **守卫放宽**（`rpcHandler.ts`）：
  新增 `requireRemoteSessionOrSidechat` 守卫函数，替换 `sessionGetMeta`、`sessionGetMessages`、`sessionGetMessagesTail`、`sessionGetRuntime`、`sessionSend`、`sessionCancel`、`sessionWarmUp`、`sessionSetModel`、`sessionSetEffort` 九个方法的入口检查，使 sidechat 分支可正常调用上述基础会话能力。
- **新增分支专用 RPC**：
  - `sidechat.open { parentId }`：
    1. 查活：`sessions.list().find(s => s.sidechat && s.parentId === parentId)` 命中直接返回；
    2. 新建：调用 `sessions.fork(parentId, { sidechat: true })` 生成分支；
    3. 隔离：**2026-11-27 起不再强切隔离** —— 全引擎 `sidechatIsolation = 'none'`，分支继承父会话 `permissionMode`，`planMode` 恒 `false`（旧版「Codex 自动 `setPlanMode(branchId, true)`」已下线）；
    4. 默认档：套用 `settings.engineDefaults[engine].effort`；
    5. 预热：执行 `warmUp` + `hydrateThinkingCatalog` 并主动向客户端推送 runtime；
    6. 返回：`{ ...toSafeMeta(meta), forkSeedCount, forkAnchorText }`。
  - `sidechat.close { sessionId }`：校验目标为 sidechat 后调用 `sessions.delete(branchId)` 彻底销毁分支会话。
- **发送侧护栏注入（已下线）**：
  2026-08-29 版曾在 `sessionSend` 内为命中 `sidechatNeedsGuard` 的分支前置 `SIDECHAT_GUARD + '\n\n'`；2026-11-27 起 `sidechatNeedsGuard` 全引擎 `false`，新消息不再拼护栏，历史落盘消息的护栏前缀改由主进程加载期剥离（契约 309）。
- **事件通道放行**（`remoteService.ts`）：
  将 `text.delta`、`thinking.delta`、`tool.upsert`、`plan.update`、`session.turnEnded`、`pushRuntimeFor` 的门禁升级为 `isRemoteEventVisible`；`session.list`、`session.updated` 等广播仍保持 `isRemoteVisible` 拦截。

### ③ 移动端全屏覆盖层（`mobile/src/components/SideChatOverlay.tsx`）

- **覆盖层生命周期**：
  采用 `useEnterLeave` 状态机管理 `sheet-dock-in` / `sheet-dock-out` 进离场动画，挂载时内置 `useBackIntercept` 拦截物理返回键（返回仅关闭覆盖层，保留分支会话）。
- **消息流与种子历史裁切**：
  复用 `loadTailWindow` 分页机制，通过 `messages.slice(branch.forkSeedCount ?? 0)` 仅渲染分支产生的新消息，向上滚动加载也受限于种子边界；复用 `MessageBubble` / `TurnParts` / `foldFinishedTurns` 消息渲染流水线。
- **迷你独立 Composer**：
  - 包含多行自适应输入框与发送/停止按钮；
  - 复用 `ModelPicker` 与 `EffortPicker`，使移动端分支可独立选用不同模型和思考深度（直接作用于分支 sessionId，不影响主会话）；
  - busy 状态由本地发送标记与 `session.turnEnded` / `dispatching` 事件组合推导；
  - 顶栏提供独立删除按钮（带二次确认），调用 `sidechat.close` 彻底销毁分支。

### ④ 会话页顶栏入口与多语言（`mobile/src/pages/SessionPage.tsx` / `mobile/src/i18n/`）

- **顶栏入口**：在会话页顶部标题栏新增 `GitFork` 图标按钮，点击即发起 `sidechat.open`，加载完成后平滑滑入 `SideChatOverlay`；
- **国际化与术语统一**：在 `types.ts`、`zh.ts`、`en.ts` 中将展示文案统一收敛为 **`Sidechat`**（`sidechatTitle: 'Sidechat'`、`sidechatPlaceholder: '在 Sidechat 里提问（不影响主对话）'` 等），与桌面端保持一致的心智模型，避免物理左右或 Git 永久分支概念造成的语义歧义。

### ⑤ 图片附件支持与公共图片服务抽离（2026-08-29 追加，`mobile/src/services/images.ts` / `mobile/src/components/SideChatOverlay.tsx` / `src/main/remote/rpcHandler.ts`）

- **公共图片服务抽离**（`mobile/src/services/images.ts`）：
  将图片附件的核心规则与工具函数从 `SessionPage.tsx` 抽离为公共服务模块：
  - **常量与限制**：`MAX_IMAGES = 6`、`MAX_IMAGES_BASE64_TOTAL = 5MB`；
  - **重采样压缩**：`addImageFiles` 对静态图（含 iOS HEIC 与 Android 空 MIME）统一经 Canvas 重采样为最长边 2048 的 JPEG（q0.9），保留动图 gif/webp 首选格式，产出内存 base64 与本地预览 object URL；
  - **动态超时与历史缓存**：提供 `sendTimeoutMs` 依附件大小动态缩放发送超时时间；提供 `userImageCache` 模块级内存缓存（`cacheUserImages` / `getCachedUserImages`）供跨组件复用历史用户图片。
- **SideChatOverlay 图片附件与历史图接入**：
  - 底部控制栏左侧增加相册选图按钮（`addImage`）与隐藏 `file input`，选图后直接渲染预览缩略图条；
  - 投递消息时内联 base64 附件，立即上屏带本机预览的乐观气泡，发送失败自动恢复待发图片与输入框文本；
  - 消息流接入 `session.getUserImages` 批量懒加载与内存缓存，分支历史中的带图消息正常展示缩略图与点击全屏灯箱。
- **服务端 RPC 守卫放行**（`src/main/remote/rpcHandler.ts`）：
  将 `session.getUserImages` 的守卫函数由 `requireRemoteSession` 升级为 `requireRemoteSessionOrSidechat`，解决移动端重新打开 Sidechat 分支后拉取历史图片被 4004 拒绝的设计遗漏。


### ⑥ 语音输入（STT）接入与应用内删除确认模态窗（2026-09-13 追加，详见 [§4.192 独立文档](04-192-mobile-sidechat-voice-input-and-in-app-delete-confirm.md)）

- **Sidechat 迷你输入框语音输入接入**：引入麦克风控件（`settings?.stt?.enabled` 门控），激活态呈现红底白方块与双层雷达波纹；输入框正上方附着 `VoiceInputOverlay` 灵动微抽屉，支持声浪呼吸、中性墨双层流光、转写预览与金色光标；切分支或发送时自动调用 `finishVoiceInput` 智能插入选区并不丢字；物理返回键挂载 `useBackIntercept(sttActive, ...)` 优先停止录音。
- **废除原生 `window.confirm`**：删除分支弹窗全面重构为移动端统一的应用内居中模态弹层（`showDeleteConfirm`），大圆角毛玻璃、主题底色、取消与删除主次按钮分明，由 `useBackIntercept` 挂载独立返回键栈帧安全关闭。
- **纯图片消息发送支持**：发送按钮与发送函数判定放宽，只要携带有效图片附件（`images.length > 0`），即使文本为空亦允许直接触发发送，支持副分支中的纯图片多模态探讨。
---

## 改动文件清单

| 文件 | 改动性质 | 关键变更 |
|---|---|---|
| `src/shared/sidechat.ts` | 新建模块 | 提取 `SIDECHAT_GUARD` 常量与 `sidechatNeedsGuard` 引擎判定 |
| `src/renderer/src/components/SideChatPanel.tsx` | 依赖重构/功能扩展 | 从 `@shared/sidechat` 引用护栏常量；接入 Mini Composer 图片附件选图/粘贴/缩略图/灯箱/草稿 |
| `src/renderer/src/i18n.ts` | 国际化 | 补充桌面端 `addImage` 多语言键 |
| `src/shared/remote.ts` | 协议扩展 | 新增 `isRemoteEventVisible` 判定与 `SidechatOpenResult` 类型 |
| `src/main/remote/rpcHandler.ts` | RPC 扩展 | 新增 `requireRemoteSessionOrSidechat` 守卫，注册 `sidechat.open`/`sidechat.close`，`sessionGetUserImages` 放行 sidechat（护栏注入已于 2026-11-27 下线，`session.setMode` 放行 sidechat 以支持分支内切权限） |
| `src/main/remote/remoteService.ts` | 事件流放行 | 事件广播放行 sidechat 会话，保持列表广播过滤 |
| `mobile/src/rpc/protocol.ts` | 协议同构 | 镜像 `SidechatOpenResult` 类型定义 |
| `mobile/src/services/images.ts` | 新建服务 | 抽离移动端公共图片压缩、校验、动态超时与历史图缓存服务模块 |
| `mobile/src/components/SideChatOverlay.tsx` | 新建组件/功能扩展 | 移动端全屏分支覆盖层（消息流、种子裁切、独立选择器、迷你 Composer、图片附件、历史图懒加载、删除与探活） |
| `mobile/src/pages/SessionPage.tsx` | 视图入口/重构 | 顶栏加入 `GitFork` 分支入口；图片处理重构为引用 `mobile/src/services/images.ts` |
| `mobile/src/i18n/types.ts` / `zh.ts` / `en.ts` | 国际化 | 补充 sidechat 相关的多语言定义 |

---

## 验证情况

1. **类型检查**：
   - 桌面端：`npm run typecheck`（node + web 双配置）零错误通过；
   - 移动端：`cd mobile && npx tsc --noEmit` 零错误通过。
2. **自动化测试**：
   - `npx vitest run src/main/remote src/shared` 173 个单元测试全部 PASS。
3. **功能闭环**：
   - 手机端从主会话顶栏一键打开分支，首开自动 fork 并预热，再开幂等复用已有分支；
   - 消息流正常流式打印并收敛，种子历史不重复展示；
   - 模型与思考深度可独立选择并生效；
   - 桌面端与移动端 Sidechat 均支持图片附件选图/粘贴/预览，支持纯图发送；
   - 移动端重新打开分支时历史消息中的图片可正常懒加载展示并点击灯箱放大；
   - 删除分支后关闭覆盖层并同步销毁后端会话。

## 运行中切换与进行态判定收口（2026-12-05，详见 §4.371）

- 层内除 `running` 外单独维护实时 `starting`，`turnActive = running && !starting` 同时喂给模型 / 思考档与权限入口 —— `starting` 阶段切设置不弹「执行中等待生效」。
- `session.getMeta` 加请求序号与回合代次：过期的成功回包、过期的 4004（不再误关浮层）与 `turnEnded` 后迟到的无 `turnId` `toolActivity` 都不改写进行态；`session.runtime` / `session.listChanged` 等轮询统一注入删除处理，切换分支时复位防重入标记。

## 吸顶提问胶囊 + 回到底部 + 滚动/定位事务同源接入（2026-12-14，功能设计遗漏补齐，详见 [§4.24](04-24-question-pin.md)）

**用户诉求与判据**：用户问「sidechat 怎么没有提问被滚出视窗后的悬浮气泡」，确认该浮层即 `QuestionPin` 后拍板双端都要。判据为**功能设计遗漏** —— `QuestionPin` / `BackToBottom` 只按主对话 `SessionPage` 规划过挂载面，覆盖层当时只有一套私有滚动实现 + `OverlayScrollThumb`。

**实现**：`SideChatOverlay` 删除私有滚动/前插实现，改接共享 `useSessionSharedRefs` + `useSessionScroll` + `useJumpLock`（`minStart: seed`、`enableSearchHighlight: false`），分页走 `commitOlderSlice` / `trackOlderTask` / `clampOlderPageToMinStart`，渲染项补 `data-msg-id` / `data-message-ids` 与 `.history-loader-in`；挂载 `<QuestionPin ... windowMinStart={seed} />` 与 `<BackToBottom show={!atBottom} onClick={scrollToBottom} />`。`QuestionPin` 新增 `windowMinStart`：只有越过分叉点才回落 `session.getTurnOutline`，目录/缺口区间与 `beforeId` 回包均夹在 `[forkSeedCount, …)`；`jumpLockSignal` 的锁与跳转目标改为按 `owner + sessionId` 分区登记（新增 `isJumpLockActiveForSession` / `getJumpTargetForSession`），`saveScrollPos` / `WorkedForRow` / `ActivityGroup` / `MdMermaid` 按 `SessionIdContext` 判定，主会话与分支并发定位互不踩踏。

**验证与待实测**：新增 `SideChatOverlay.scrollPin.test.tsx`（显隐/回跳/种子边界补页/并发定位隔离/关层与离场零写回/StrictMode），与桌面端合计 **29 文件 / 219 例全绿**（未跑全量）；**待用户实测**：手机分支上翻出现胶囊与 `↓`、纯文档提问显示 `[文档]`、长分支补页不拉出父会话种子历史。

---

## 手机端 Sidechat 转正为正式对话（2026-12-23 追加，详见 [§4.8 Sidechat 一键转正](04-08-sidechat.md) 与契约 869）

**背景与判据**：只读 Sidechat 聊得好时可一键转为正式对话挂到宿主 `parentId` 下（标题 `⑂ <宿主当前标题>`），**保留原 Sidechat 不关闭、不调 `sidechat.close`**，代码提交 `1d89b67d`。判据为新功能补齐（移动端入口、跨端 RPC 幂等、返回栈与删除竞态收口）。

**实现要点**：
- **入口与 RPC**：`SideChatOverlay.tsx` 顶栏顺序为 **只读胶囊 → 转正（`ArrowUpRight`）→ 删除**；调 `sidechat.promote`（`{ sessionId, opId }`，超时 120s，`SidechatPromoteResult`）。主进程复用与桌面相同的 `sessionDispatch.promoteSidechat`（全 8 引擎 `seedOnly` 独立正式会话、`permissionMode: 'default'`、不挂 `cronRail`、忙态/空分支/父缺失拒止、`opId` 幂等与单飞）。`mobile/src/components/sideChatPromote.ts` 以模块级 `promotingSet` / `promoteInFlight` / `promoteOpIds`（绑定内容指纹 `sidechatPromoteFingerprint`）跨浮层卸载/重开保持在途与幂等键。
- **禁用与在途冻结**：`canPromoteMobileSidechat` 要求 `effectiveTailLoaded`、实质分支消息、非 `busy`/`deleting`/`promoting`/`sttActive`/`voiceBusy` 且 `connState === 'ready'`；转正在途禁用返回（重装 `useBackIntercept`）、删除、`ModelEffortPicker`（`disabled` 自动收抽屉并拦截全部选择回调，`SelectSheet`/`Sheet` 同步支持禁用与离场指针守卫）、`ContextRing`、附件/输入/语音/发送。
- **路由跳转与删除竞态**：成功后 `upsertSession(r.session)` + `refreshSessions()` + 成功 toast，`onSidechatPromoted` 先关覆盖层，经 `runAfterBackInterceptSettled({ expectClose: true })` 落定后再 `replaceSessionRoute(originId, newSessionId)`（`replaceState`：返回直接回列表、不留孤立帧；切走会话则取消跳转）。在途收到删除/`4004` 挂起 `pendingDeletedRef` 到收尾后只提示一次「Sidechat 已删除」并强关层；`isSidechatSelfNotFoundError` 排除 `parent-not-found` / 带 `parentId` 的 `4004`，父对话被删时只提示「转正失败」且浮层保持打开。

**验证与待实测**：`SessionPage.sidechat.test.tsx` 6/6 通过（含空/system 禁用、`busy`/`empty-sidechat` 提示、`4004` 在途挂起收敛与 `showToast` 次数 `=== 1`、`parent-not-found` 不误关、重挂 `flush` 与成功清零）；隔离候选树移动端 `tsc` 本功能文件 0 错、`SelectSheet.test.tsx` 9/9 通过（未跑全量）。**待用户实测**：按 §4.8 移动端验收步骤核对按钮顺序、在途禁用、跳转后返回行为及两种跨端删除竞态。

---

> [← 返回总览](../index.md)
