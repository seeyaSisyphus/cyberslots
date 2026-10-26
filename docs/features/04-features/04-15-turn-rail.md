# 4.15 回合导航刻度条（TurnRail，codex 桌面版同款）
- 对话区左缘纵向居中一簇横线刻度，每轮问答对应一根；**2 轮及以上问答（≥2）才出现**（2026-10-04 由「超过 3 轮（≥4）」下调），1 轮完全不渲染——单根孤线没有导航价值
- 无悬浮默认态：全部 12px、28% 透明度的低调小灰线；仅当前轮（随滚动联动：视口 35% 高度线之下的最后一轮）以 14px、50% 透明度微弱提亮，无突兀白色长条
- 悬浮交互（鱼眼波形）：悬浮刻度变长变亮（28px / 90% 透明度），邻近横线按与焦点的距离以高斯衰减 `e^(-d²/3)` 不同比例跟随变化（近高远低）；宽高与透明度均走 260ms `cubic-bezier(0.22,1,0.36,1)` 过渡，鼠标在刻度间滑动时波形焦点平滑游动
- 悬浮浮出该轮缩略卡（提问 + 回答首个 markdown 标题 + 纯文本摘要，摘要经 strip 代码块/图片/链接/列表/引用等标记，220ms 延时收起便于移到卡片上）；点击刻度或卡片平滑滚动定位到该轮问答
- 悬浮卡内「提问 / 回答」之间以 1px 虚线分隔（`border-t border-dashed border-line`，`my-2` 上下 8px 留白）—— dashed + 主题色让边线有呼吸感而非硬切割，且不抢卡片外边框的视觉权重（提问在 faint/12px、回答在 ink/13px 字号差异下用虚线分组最自然）
- 颜色用主题变量 `var(--ink)` + 透明度插值，暗色主题呈浅灰白线、亮色主题呈深灰线，全色板自适应，告别硬编码纯白扎眼
- 轮数超过 24 时均匀抽稀为 24 根刻度（首末轮必保留），滚动联动与点击跳转映射到最近刻度
- 刻度数据：每轮 = 一条 user 消息 + 同 turnId 首条 text 回答；乐观写入的 user 消息（turnId=-1）与引擎 user.echo 按文本去重；锚点 = 消息包装 div 的 `data-msg-id`；ResizeObserver 跟踪流式输出/折叠展开导致的高度变化重测偏移
- 实现：`src/renderer/src/components/TurnRail.tsx`（挂载于 ChatView 消息滚动区左缘）；i18n 词条 `turnRailJump` / `turnRailPending`（zh+en）；显示门槛的边界由 `src/renderer/src/components/TurnRail.test.tsx` 钉住（1 轮不渲染 / 2·3·4 轮分别渲染 2·3·4 根刻度）
- 跨端单一真源与同源下沉（2026-10-26）：显示门槛 `MIN_TURNS = 2` 与回合提炼算法 `collectTurnOutline` 整体下沉至 `src/shared/turnOutline.ts`（契约 202），桌面 `TurnRail.tsx` 移除本地重复提取代码，与移动端标题菜单「回合目录」抽屉（`TurnOutlineSheet`）共用同一套判据与数据模型；详见 [4.333 移动端对话正文零布局占用滚动指示线与跨端同源回合目录抽屉](04-333-mobile-session-zero-layout-scrollbar-and-turn-outline.md)

> [← 返回总览](../index.md)
