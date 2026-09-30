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

> [← 返回总览](../index.md)
