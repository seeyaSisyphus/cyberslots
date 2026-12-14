# 4.24 顶部钉住当前提问（QuestionPin，2026-07-30）
- 交互：某条提问气泡**完全滚出视口上缘**后，消息区顶部浮出一颗右对齐的提问胶囊（与用户气泡同色系 `bg-bg-active`、圆角胶囊 + 描边 + 阴影、单行 truncate 摘要，与消息列同轴 max-w-3xl 右对齐呼应提问本来的位置）；点击胶囊平滑滚动回跳到该提问（与 TurnRail 跳转手感一致）
- 接棒与防重叠（sticky 分组头手感）：下一条提问顶缘侵入胶囊占据的顶部区域（8px 边距 + 胶囊实高 + 6px 间隙）时，按侵入量 `translateY` 把胶囊往上推出视口（外层 overflow-hidden 裁切），越过顶缘后接棒换字，全程无重叠；接棒换字带 180ms 从上滑入动画（key=消息 id 触发重播），被上推期间关掉入场动画防与推出位移叠加闪跳，transition 收紧为 colors 防 transform 被过渡拖慢跟不上滚动
- 数据安全：纯只读浮层——只读 store messages 派生，不改消息流布局、不碰任何消息数据与持久化路径
- 测量：同 TurnRail 方案（`data-msg-id` 锚点 + `offsetTop`，scroller 为 relative 定位父）；滚动 rAF 节流 + ResizeObserver 监听内容高度变化（流式输出/折叠展开）重算，消息增删（新提问/回退截断）立即重算
- 范围：主对话区 ChatView + Sidechat 分支面板（双端，2026-12-14 补齐，见本文件末节）；赛马泳道仍不启用
- 实现：`src/renderer/src/components/QuestionPin.tsx`（挂载于 ChatView 消息滚动区顶部浮层）+ index.css `question-pin-in` 入场动画；i18n 词条 `pinnedQuestionJump`（zh+en）

## 移动端 PWA 同构收口（2026-09-17）
- **移动端移植与对齐**：移动端实现 `mobile/src/components/QuestionPin.tsx`，与桌面端完全保持一致的交互哲学——**右对齐（`justify-end px-4`）呼应右浮动的用户提问气泡**；
- **纯文本无箭头**：移除多余的 `↑` 向上箭头，仅展示纯提问文本单行截断（`truncate`），释放窄屏横向空间并消除操作视觉噪音；
- **材质同源**：采用 `color-mix(in srgb, var(--bg-hover) 90%, transparent)` + `backdrop-filter: blur(16px)` + 细微边框，与新的中性实体用户气泡同色系呼应；
- **事件监听守卫**：补齐 `addEventListener('scroll', run, { passive: true })`，确保真机滚动时实时精准计算接棒与推出；
- **纯图片提问支持与 `[图片]` 占位**：吸顶提问候选判据复用 `@shared/questionPin` 单一实现（`isPinnableQuestion`），纯图片（无文字）提问同样计入钉住序列，防止吸顶胶囊越过纯图片提问误钉上一轮历史文字提问；胶囊文本自适应展示多语言 `[图片]` / `[Image]`（`pinnedQuestionImage`）占位，点击精准平滑回跳该图片提问；
- 详见 [04-features/04-227-mobile-user-bubble-contrast-and-question-pin-parity.md](04-227-mobile-user-bubble-contrast-and-question-pin-parity.md)。

## 移动端长对话局部窗口的目录兜底胶囊（2026-11-15，功能设计遗漏补齐）
- **用户诉求与背景**：用户在一条数千条消息的超长会话中上翻，报告「**上面消息的提问气泡都没加载出来了**」。核对会话原始消息库确认：整场对话仅 3 条 `kind: 'user'` 提问（`idx 0` 审核指令、`idx 2056` 与 `idx 3586` 两条「继续」），其余为 Antigravity 切号交接续跑与后台任务延迟唤醒产生的自动续跑回合 —— 即**该区段本就没有提问气泡**；但手机端按需加载只保留局部窗口（`AUTO_WARM_WINDOW_MAX = 240`），更早的提问尚未进入已加载窗口，吸顶胶囊仅扫描已加载消息，导致「上一条提问」这一上下文锚点整体消失。属**功能设计遗漏**：长对话改为按需加载后，吸顶胶囊的候选来源未同步扩展到全量历史。
- **① 兜底来源（轻量回合目录）**：移动端 `QuestionPin` 新增 `windowStart` / `windowGapStart` / `windowGapEnd` / `windowGapTailKey` / `windowTotal` 五个局部窗口参数；`resolvePinnedState` 在**已加载窗口内找不到越顶提问**时（`cur == null && windowStart > 0`），改按轻量目录 `session.getTurnOutline` 取全量历史最近一条提问兜底显示，目录项按 `msgIndex` 升序缓存于组件内 `outline` state（`totalMessages` 随 `windowTotal` 校验，缩小或缺口越界即判定陈旧并重新拉取）。
- **② 内部缺口优先级**：窗口存在内部未加载缺口时（`windowGapStart < windowGapEnd`），视口进入缺口右侧即优先钉住**缺口内**最近一条提问（搜索范围 `[gap.start, gap.end)`），而非缺口之前已加载的旧提问，避免「胶囊钉住的是很早以前那一问」的时间错觉。
- **③ 顶区让位**：顶部「↑ 上滑或点击加载更早消息」加载行仍占据顶区时（`.history-loader-in` 可见），不叠放兜底胶囊，只先预取目录以便滑过即显。
- **④ 失败退避重试**：目录拉取失败后记录失败签名与时刻，**5 秒退避**后自动重试（`outlineRetryTick` 触发重跑），成功后恢复胶囊；切会话时清空失败与完成签名，避免跨会话串味。
- **⑤ 点击回跳闭环**：兜底胶囊点击走 `handleJumpToQuestion` → `handleJumpToTurn`（与回合目录抽屉同一条定位事务），目标未加载时经 `runJumpOlderPaging` 批量补页拉齐历史后落位，落点偏移 12±8px 且**绝不回退贴底**。
- **关键文件**：`mobile/src/components/QuestionPin.tsx`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/pages/messageWindow.ts`（`runJumpOlderPaging`）、`mobile/src/components/QuestionPin.test.tsx`、`mobile/src/pages/SessionPage.questionJump.test.tsx`。
- **验证** —— 定向 **5 文件 / 36 例全绿**（`QuestionPin.test.tsx` 9 例含「局部窗口上方提问尚未加载时按需拉取轻量目录」「视口进入内部缺口右侧时优先钉住缺口内最近提问」「目录拉取失败后退避 5 秒自动重试」三例；`SessionPage.questionJump.test.tsx` 17 例含新增「M 未加载历史提问：目录兜底胶囊可点击，补页后落位且不回退贴底」一例；另有 `TurnOutlineSheet.test.tsx` 2 例、`SessionPage.onDemandScroll.test.tsx` 7 例、`SessionPage.stickyBottom.test.tsx` 1 例）。`typecheck:mobile` 剩余 4 处报错位于 `SessionManager.ts` / `AntigravityAdapter.ts`（其他会话在途改动，契约 359 点名归属），本改动文件零新增类型错误；定向 `oxlint` 0 error。按契约 417 **未跑全量**。**待用户实测**：手机端进入长会话上翻到连续自动续跑区段，顶部应仍显示上一条提问；点击后自动补齐历史并落到对应提问气泡。
- **行为口诀**：**「长文只载局部窗，提问锚点回落目录；缺口优先取内侧，点胶囊补页再落位」**。

## Sidechat 双端接入：吸顶提问胶囊 + 回到底部悬浮钮（2026-12-14，功能设计遗漏补齐，契约 810）

**用户诉求与判据**：用户先问「sidechat 怎么没有提问被滚出视窗后的悬浮气泡」，确认代码里该浮层即 `QuestionPin`（吸顶提问胶囊）后拍板「吸顶胶囊和回到底部的，sidechat 双端都要」。判据为**功能设计遗漏** —— 这两个视口控件自建立起只规划了「主对话宿主」一条挂载面：桌面 `ChatView` 把 `<QuestionPin>` / `<BackToBottom>` 作为滚动区的绝对定位兄弟层叠在 `relative min-h-0 flex-1` 包裹里，手机 `SessionPage` 同构；而 `SideChatPanel` 按简化「mini 面板」实现（`<aside>` 里直接是滚动容器 + `MessageList`），`SideChatOverlay` 也只有一套私有滚动实现 + `OverlayScrollThumb`，两端的侧分支都没有这层浮层。后果是分支内长回答上翻时「当前提问」这一上下文锚点整体消失、离底后也没有回底入口，与主对话体验割裂。同轮一并收口两处同源遗漏（纯文档提问的钉住判据、分支分页不得越过分叉点）与一处跨面板约束（定位锁与跳转目标的所有权）。

**桌面端（`SideChatPanel.tsx` / `QuestionPin.tsx`）**：
- **① 浮层宿主同构**：`<aside>` 内新增 `relative min-h-0 flex-1` 包裹，`scrollRef` 补 `relative h-full`（`QuestionPin` 依赖滚动容器作 `offsetParent` 测 `offsetTop`，与 `ChatView` 同构），在滚动区之后挂 `<QuestionPin sessionId messages={visible} scrollRef onBeforeJump />` 与 `<BackToBottom show={!atBottom} onClick={scrollToBottom} />`；`onBeforeJump` 取共享 `useStickToBottom` 的 `interrupt` 并经 `stickInterruptRef` 稳定引用（同 `ChatView`，避免每次 render 击穿 `memo(QuestionPin)`）。
- **② 消息源可注入**：`QuestionPin` 新增可选 `messages`（缺省仍订阅 `ui[sessionId].messages`，主对话零变化），SideChat 传 `forkSeedCount` 之后且含 pending 的可见切片 —— 分支继承的父历史不会被钉住；`data-msg-id` 选择器统一走 `CSS.escape` 兜底（id 含引号/反斜杠不再抛错），用户消息浅比较补 `attachments`（同图不同文不再漏更新）。
- **③ 纯文档提问（双端同源）**：`@shared/questionPin` 的 `isPinnableQuestion` 纳入 `documentCount` / `documentNames`，新增 `formatPinnedQuestionDocuments` 生成 `[文档] 文件名` 摘要（`sharedUi` 词条 `pinnedQuestionDocument`，zh `[文档]` / en `[Document]`）；桌面从 `attachments` 经 `uploadedDocumentNames` 提炼，手机直接用消息上的文档字段 —— 纯文档提问不再被跳过而误钉上一轮文字提问，也不再复用 `[图片]` 文案。

**移动端（`SideChatOverlay.tsx` / `QuestionPin.tsx` / `messageWindow.ts`）**：
- **④ 滚动与定位同源**：`SideChatOverlay` 删除私有滚动/前插实现，改接 `useSessionSharedRefs` + `useSessionScroll` + `useJumpLock`（`minStart: seed`、`enableSearchHighlight: false`），分页统一走 `commitOlderSlice` / `trackOlderTask` / `clampOlderPageToMinStart`，渲染项补 `data-msg-id` / `data-message-ids` 锚点与 `.history-loader-in` 加载行，`onPointerDown` 接 `onListUserIntent`；随后挂载 `<QuestionPin ... windowMinStart={seed} />` 与 `<BackToBottom show={!atBottom} onClick={scrollToBottom} />`。
- **⑤ 分叉点下界**：`QuestionPin` 新增 `windowMinStart`（默认 0）—— 只有 `windowStart > windowMinStart` 才回落 `session.getTurnOutline`，缺口与目录匹配区间统一夹到 `[forkSeedCount, …)`；`messageWindow` 的 `hasOlderMessages` / `applyOlderSlice` / `mergeGapWindow` / `closeOrShrinkGap` / `runJumpOlderPaging` 全量补 `minStart`，`clampOlderPageToMinStart` 夹紧 `beforeId` 回包的**实际 `start`**（活跃流式重排会让锚点漂移，请求 offset 不决定返回范围），跨越种子的 gap 只回填 `>= seed` 段并让 `WorkedFor` 外层折叠恢复；`sliceMessagesAfterSeed` 兼容跨越边界的缺口布局；`findGapAnchorKey` 抽到 `messageWindow` 由 `SessionPage` 与覆盖层共用。
- **⑥ 多面板定位锁隔离（`jumpLockSignal.ts` / `useJumpLock.ts`）**：锁与跳转目标从全局单值改为按 `owner`（各 `useJumpLock` 实例的 `Symbol`）+ `sessionId` 分区登记，新增 `isJumpLockActiveForSession` / `getJumpTargetForSession`；`saveScrollPos`、`WorkedForRow` / `ActivityGroup` 自动展开、`MdMermaid` 高度补偿改按 `SessionIdContext` 的会话 id 判定（无会话上下文才回退全局兼容视图）。主会话与分支同时定位时互不清锁、互不抢目标，关层只释放自己那一份。
- **⑦ 生命周期防护**：`SideChatOverlay` 引入 `closingRef` / `isOpAlive(sessionId, opGen)` 统一判据（首屏尾窗、runtime、meta 轮询、分页、发送与 `finally`、refetch 阶梯、图片懒加载），`requestClose` 后 220ms 离场窗口零写回；`React.StrictMode` 二次 setup 复位 `closingRef`；切分支清空 `pending` / `previews` / 图片在途集合并以 `activeWindow` / `effectiveTailLoaded` 阻断首帧沿用旧窗口；`applyOlderSlice` 在并发 `refetch` 已闭合缺口时先判 `!cur.gap`（不再读 `cur.gap!.start` 抛 `TypeError`），空切片同时校验缺口右沿与锚点一致。
- **⑧ 纯文档目录（`turnOutline.ts` / `remote.ts`）**：`TurnOutlineItem` / `RemoteTurnOutlineItem` 增可选 `documentCount` / `documentNames`（`imageOnly` 保留兼容旧端），`isTurnQuestionMessage` 直接复用 `isPinnableQuestion` 单一判据，桌面 `attachments` 里的文档路径经 `isRemoteUploadPath` + `displayAttachmentName` 提炼；未加载历史里的纯文档提问在胶囊兜底与回合目录中都显示文档名而非 `[图片]`。

**关键文件**：`src/renderer/src/components/SideChatPanel.tsx`、`src/renderer/src/components/QuestionPin.tsx`、`src/shared/questionPin.ts`、`src/shared/turnOutline.ts`、`src/shared/remote.ts`、`src/shared/i18n/sharedUi.ts`、`mobile/src/components/SideChatOverlay.tsx`、`mobile/src/components/QuestionPin.tsx`、`mobile/src/pages/messageWindow.ts`、`mobile/src/pages/session/useJumpLock.ts`、`mobile/src/pages/session/sessionScrollHelpers.ts`、`mobile/src/services/jumpLockSignal.ts`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/components/{TurnStats,ActivityGroup,MdMermaid}.tsx`。

**验证**：新增 `src/renderer/src/components/SideChatPanel.scrollPin.test.tsx`（桌面分支贴底/离底显隐、跳过 `forkSeedCount` 父历史、点击回跳后流式追高不被拽回底部、点击回到底部、前一文字后一纯文档接棒）与 `mobile/src/components/SideChatOverlay.scrollPin.test.tsx`（手机分支显隐与回跳、长分支经目录补页止于 `forkSeedCount`、主会话与覆盖层并存时 `jumpLockSignal` 按 `owner/sessionId` 隔离、关层/切分支/离场窗口零写回、StrictMode 复位、跨种子 gap 回填与 `WorkedFor` 折叠恢复）；`QuestionPin.test.tsx` 补 `windowMinStart` 与纯文档摘要、`messageWindow.test.ts` 补 `minStart` 夹紧与并发闭合缺口、`MdMermaid.test.tsx` 补双会话隔离。终态定向 `npx vitest run` **29 文件 / 219 例全绿**（20 文件 152 例：`questionPin` / `turnOutline` / `sessionLinkSlice` / `rpcHandler.turnOutline` / `sessionMessageReads` / i18n 双检 / `packGate.smoke` / 双端 `QuestionPin` / `BackToBottom` / `SideChatPanel.{layout,scrollPin}` / `TurnRail` / `MdMermaid` / `TurnOutlineSheet` / `SideChatOverlay.{attachments,turnActive,scrollPin}` / `messageWindow`；9 文件 67 例：`SessionPage.{questionJump,searchHighlight,sidechat,scrollbar,stickyBottom,onDemandScroll,topMask,adaptivePage,forkBack}`，含 `questionJump` 18/18）。`typecheck:node` / `typecheck:mobile` exit 0，本任务文件在 `web` / `tests` 配置下过滤检查零错误（全量 web 被并行会话在途文件阻断，契约 359 点名归属），`hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `check-deps` / `contract-verify` / `rpc-wire-parity-guard` / `perf-hygiene-guard` / `interaction-state-guard` 全通过；改动文件 `oxlint` 0 error（1 条既有未使用变量 warning 在 `QuestionPin.test.tsx`），`git diff --check` 通过；`scope-guard` 本任务文件全在允许面（其余越界项为并行会话在途改动，未触碰）。按契约 417 **未跑全量**。**待用户实测**：① 桌面打开 Sidechat 连续多轮长回答后上翻 —— 提问气泡越顶后出现胶囊、离底出现 `↓`，点胶囊平滑回跳且不被流式拽回底部，点 `↓` 回到底部并隐藏；② 手机分支同样复现，且纯文档提问显示 `[文档] 文件名`、长分支补页不拉出父会话种子历史；③ 主会话定位进行中打开分支并各自定位/关层 —— 互不打断、无卡死与幽灵弹窗。

**行为口诀**：**「侧分支也是对话 —— 胶囊与回底按钮必须同源挂上；分支翻页只认分叉点，父历史一条不许拉；两个面板同时定位，锁和跳转目标各归各的主人」**。

> [← 返回总览](../index.md)
