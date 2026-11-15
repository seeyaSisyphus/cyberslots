# 4.24 顶部钉住当前提问（QuestionPin，2026-07-30）
- 交互：某条提问气泡**完全滚出视口上缘**后，消息区顶部浮出一颗右对齐的提问胶囊（与用户气泡同色系 `bg-bg-active`、圆角胶囊 + 描边 + 阴影、单行 truncate 摘要，与消息列同轴 max-w-3xl 右对齐呼应提问本来的位置）；点击胶囊平滑滚动回跳到该提问（与 TurnRail 跳转手感一致）
- 接棒与防重叠（sticky 分组头手感）：下一条提问顶缘侵入胶囊占据的顶部区域（8px 边距 + 胶囊实高 + 6px 间隙）时，按侵入量 `translateY` 把胶囊往上推出视口（外层 overflow-hidden 裁切），越过顶缘后接棒换字，全程无重叠；接棒换字带 180ms 从上滑入动画（key=消息 id 触发重播），被上推期间关掉入场动画防与推出位移叠加闪跳，transition 收紧为 colors 防 transform 被过渡拖慢跟不上滚动
- 数据安全：纯只读浮层——只读 store messages 派生，不改消息流布局、不碰任何消息数据与持久化路径
- 测量：同 TurnRail 方案（`data-msg-id` 锚点 + `offsetTop`，scroller 为 relative 定位父）；滚动 rAF 节流 + ResizeObserver 监听内容高度变化（流式输出/折叠展开）重算，消息增删（新提问/回退截断）立即重算
- 范围：仅主对话区 ChatView（sidechat 侧栏与赛马泳道空间小暂不启用）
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

> [← 返回总览](../index.md)
