# 4.43 主题化自定义 Tooltip（替代原生 `title=`，2026-08-18）

- **背景与定位**：项目里 60+ 个 `.tsx` 共计 **~450 处**散落 `title="…"` 原生 tooltip——浏览器默认黄色方块，与项目品牌色板（Notion 米白 / Solarized 暖阳 / Everforest 森林 × 浅深模式 6 套主题）完全脱节，且原生 tooltip 行为与项目现有 `useOverlayTransition` / `useMenuAnimation` 弹层生态、GPU 合成层规范脱节。属「悬浮提示只按浏览器默认规划、未按品牌主题与弹层体系规划」的设计遗漏。本模块新增**通用 `Tip` 组件**统一收口，全应用替换原生 `title=`；触发元素一律走主题 token，弹出方向/对齐/延迟/避边/箭头/单行模式走组件 API。

## 组件形态与 API

- **位置**：`src/renderer/src/components/Tip.tsx`。
- **包裹式 API**（children 必为单个 `ReactElement`）：

  ```tsx
  <Tip content="复制代码" side="top" delay={400}>
    <button><Copy size={12} /></button>
  </Tip>
  ```

- **属性**：
  - `content: ReactNode` —— 必填，传 `null` / 空串 / `disabled:true` 时原样渲染 children、不渲染 tooltip；
  - `side?: 'top' | 'bottom' | 'left' | 'right'` —— 弹出方向，默认 `top`；
  - `align?: 'start' | 'center' | 'end'` —— 沿边对齐，默认 `center`；
  - `delay?: number` —— 进入延迟 ms，默认 `400`（与原生 title 体感接近；侧栏标题防抖传 `500`）；
  - `disabled?: boolean` —— 条件性关闭（如无 `statsTitle` 时不弹 token tip）；
  - `nowrap?: boolean` —— 强制单行（`whitespace: nowrap` + `maxWidth: none` + `wordBreak: normal`），适合短文本 token 统计、角色标签等不需要折行的场景；默认 false；
  - `maxWidth?: number | string` —— 自定义最大宽度（默认 `280px`；`nowrap` 时为 none）。支持结构化浮层（如 Workspace 目录透视 `maxWidth={380}`）舒展排版；
  - `onlyOverflow?: boolean` —— 仅在目标元素内容实际产生横向或纵向溢出截断（`el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1`）时才激活 tooltip。数据列表、URL、日志、超长会话标题等场景标配；
  - `interactive?: boolean` —— 可交互浮层模式（默认 false，常规提示保持 pointer-events: none 纯只读）。开启后接管指针 `pointer-events: auto`，支持鼠标从触发钮移入浮层继续悬停（180ms 间隙穿越宽限）、浮层内部独立滚轮滚动不误收，并通过 `--tip-avail-h` 下发可用高度供长内容自适应（详见 §4.278）。
- **行为细节**：`pointer-events: none`（不拦截点击）；点击触发元素立即关闭（操作反馈优先）；hover 进入 400ms 延迟（可配置）、离开 100ms 退出动画；视口碰边自动翻转（上下 / 左右单轴）+ 箭头自动重定位。

## 实现关键

- **portal 到 body 规避 `will-change` 包含块**（与 §4.37 同源机制）：主视图根常驻 `view-enter` 带 `will-change: transform`，祖先 `transform` 会让 `position: fixed` 退化为相对祖先，Tooltip 整体飘移——故 Tip 走 `createPortal(node, document.body)` 脱离子树。
- **定位策略 = `getBoundingClientRect` + `calcPosition` 纯函数**：入参 = 触发元素 rect、tooltip 自身测量宽高、side/align，输出 `{ top, left, actualSide, arrowLeft/Top }`；`EDGE_PAD=8` 距视口边缘最小距离，碰边自动翻 `actualSide` + 重新计算 arrow 偏移。`window scroll/resize` 监听立即关闭（避免位置错位）。
- **箭头**：`Arrow` 子组件，5×5 SVG 三角，按 `actualSide` 旋转 + 定位（`left`/`top` 像素），与 tooltip 同 `--bg-panel` 描边色（描边即外框 1px 延伸，不破坏圆角）。
- **进出场动画**：`tip-in` / `tip-out`（CSS keyframes，100ms，进场 `opacity 0→1 + scale 0.96→1 + translateY(--tip-dy/-dx)`，离场反向）；**离场类保留 `will-change`，进场类不挂**——与 §4.11「动画类 will-change 收口」一致（常驻 `*-in` 类在 pop-out/overlay-out 才挂 will-change 绑合成层，规避文字纹理化丢失亚像素抗锯齿）。
- **children 注入策略**：`cloneElement` 注入 `ref` + `onPointerEnter/Leave/Down`（保留原 props）；多个 Tip 嵌套时各自事件独立、不互踩。
## 应用范围

- **覆盖 ≈ 30 个文件、~100 处**：侧栏（`Sidebar.tsx`）、总控台（`MissionControl.tsx`、三列头、cron 条、阶段进度条、上下文环等）、赛马（`RaceView.tsx` / `RaceLane.tsx` / `JudgePanel.tsx` / `RaceCircuit.tsx` / `ArtifactsPreview.tsx` / `EliminateButton.tsx`）、工作区（`DiffView.tsx` / `FilePreview.tsx` / `FileTree.tsx` / `WorkspacePanel.tsx`，含 line number / 文件路径 / 折叠区 / 预览 minimap）、网页面板（`WebBrowserPanel.tsx` / `WebDebugDrawer.tsx` / `WebExternalAnnotateDialog.tsx` / `WebPasswordSaveDialog.tsx`）、Composer（`IconBtn` 内部化）、SessionCard、TerminalPanel、AtFileMenu、changeStats、MdLink、DotMenu、changedFilePath、WorkspaceDialog、App.tsx 标题栏、CronBuilder/OncePicker NumberInput、RaceSetup 角色调谐、**用量统计（`UsageView.tsx` 2026-08-19 全量 7 处接入——引擎筛选全部/单引擎按钮、套餐余量刷新、OMP 刷新、排序表头、时间范围选择器、汇总费用卡、按模型费用单元格，详见 §4.16「按模型聚合行费用 tip 升级为结构化纵向对齐弹窗」）**。
- **组件内化**：`IconBtn`（`FilePreview.tsx` / `Composer.tsx` 两份）、`ConfirmTrashButton`、`DockTab`、`RailButton`、`TermRailButton`、`NumberInput` 等已有 title 属性的内部组件——**改造其内部 `<button title={title}>` → `<Tip content={title}><button …>…</button></Tip>`**，所有调用方自动生效，不需改 caller。IconBtn 同款机制覆盖 `goal` 目标编辑/暂停/继续/删除、`fp` 编辑工具栏、`railOpenIn`、`fpEdit/fpWordWrap/fpExitEdit` 等全部 IconBtn 调用。
- **保留未转换（正确行为）**：
  - **组件 props**（`<Section title=>`、`<BoardColumn title=>`、`<RaceLane title=>`、`<ArtifactZoom title=>`、`<Column title=>`、`<RailButton title=>` 实际是 prop）—— 这些是可见标题文字、不是浏览器 title；
  - **`confirmTitle` / `windowTitle` / `tooltipText`** 等其他 prop 名 —— 不属于本模块范围；
  - **拖拽手柄**（`WebDebugDrawer.tsx` 顶部 `cursor-ns-resize`）—— 拖动手柄保留原生 title（拖动期与原生 hover 行为一致，避免 portal 浮层干扰拖拽手感）。


## 2026-08-23 原生 title 推广收口（5 个文件 7 处替换）

- **背景**：[§4.43](#组件形态与-api) 落地后全应用已覆盖 ≈ 30 个文件 ~100 处，但仍有 7 处散落原生 `title=` —— 审计 + 全量 `grep title=` 实测定位：
  - **`src/renderer/src/components/BrowserPanel.tsx` 188 行 `scrollToBottom` 按钮**：原 `title="..."` 替换为 `<Tip content="...">`，导入同步去重（重复 Tip 行已合并）。
  - **`src/renderer/src/components/ComputerPanel.tsx` 166 行 `scrollToBottom` 按钮**：同款，导入同步去重。
  - **`src/renderer/src/components/ChatView.tsx` 767 行 `scrollToBottom` 按钮**：同款，Tip 导入早已就绪（54 行），无需新增。
  - **`src/renderer/src/components/ChangesBar.tsx` 三处**：① 48 行 dismiss 按钮（`title` → `<Tip>`，`aria-label` 保留以满足可访问性）② 65 行 untracked Info `<span>`（纯图标，外层 `<span>` 包裹挂 Tip）③ 72 行 tracked 按钮 `<Tip content={e.path}>`（路径直接走 content）。同步补 `CollapsibleGroup` 导入（审计发现历史丢失）。
  - **`src/renderer/src/components/SelectionChip.tsx` 两处**：① AnnotationChip 42 行 `<Tip content={\`${label} — ${sel.url}\`}>` 单字符串 content ② CodeOrTerminalChip 84 行多行 title 转 **ReactNode** —— 原 title 拼接「路径 + 行数 + 截断警告」三段以 `\n` 分隔，AGENTS.md「Tip 不做 pre-line 处理、换行会被折叠成空格」故改用 ReactNode 渲染 `<div className="font-mono">{sourcePath}</div>` + 行数 div + truncate warn div。同步补 `useT` / `../selections` 导入（编辑时重 PUT 覆盖缺失）。
- **设计要点**：多行内容一律 ReactNode —— `<Tip content={string}>` 与 `<Tip content={<div>...</div>}>` 共存于 §4.43「content 支持 string | ReactNode」定义，本次推广是首次大规模在生产组件中落地 ReactNode 形态。
- **验证**：`npm run typecheck` 双配置通过、`npx vitest run` 全量 1074/1074 通过（policy.test 排序修复 + 6 项审计修复一并落回归）。

## 触发范围收口（设计决策）

- **触发元素必须单一意图**：trigger 元素 = 单一可 hover 目标；同一元素承载「按钮 + 浮层」两套交互时，Tip 应只包裹真正需要悬浮提示的部分，**不裹整行**——否则「点 A 按钮」也会弹「B 元素」的 tip，串台。
- **Token 统计行 tip 收口**（`MessageItem.tsx` TurnStats）—— 早期实现把整个 stats 行 `<div>` 裹在 `<Tip content={statsTitle}>` 里，导致「点只复制最终结论按钮 / 上下文环 / 复制整回合回答按钮」都触发 token tip 浮出遮挡内容。已收口为：外层 `<div>` 不挂 Tip，**只把 `parts.map(...)` 数字文本 `<span>` 单独裹 Tip**，并加 `nowrap` 强制单行（「↑ 本回合累计上行（含写/读内为缓存命中率）· ↓ 下行 · t/s 输出速度 · 用时」整条不再折行）。
- **用量入口触发按钮 Tip 撤除**（`UsageQuota.tsx` 侧栏入口）—— `<Tip content={t('usageEntry')}>` 包在 hover 触发的小窗按钮上时，hover 期间 tip 与小窗**同时浮出叠加**遮挡小窗内文字。已撤除外层 Tip（小窗内部 truncate 文本的 Tip 仍保留——那些是给「邮件地址截断 / 错误信息截断」补充完整内容，与触发不冲突）。
- **超长截断文本 500ms 延时悬浮展示（2026-09-12，侧栏会话标题收口）**：在侧栏会话行（`SessionRow`）等高密列表中，标题超长截断（`truncate`）后用户需要查看全貌，但若鼠标随意划过就立刻弹出气泡会造成严重的视觉闪烁与干扰。通过 `<Tip content={...} delay={500} onlyOverflow side="top" align="start">`，达成双重守卫：未发生截断的短标题 100% 静默不弹，发生截断的标题必须悬停停顿满 500ms 才优雅浮出，兼顾可访问性与免打扰。
- **自定义最大宽度与结构化浮层排版（2026-09-12，工作区目录透视收口）**：扩展 `maxWidth` 属性，打破默认 280px 限制；在工作区目录透视卡片（`WorkspaceFoldersTip`）中传 `maxWidth={380}`，结合 `w-max min-w-[140px] max-w-[360px]` 容器，让绝对物理路径等内容舒展呈现。

## 内容尺寸变化自适应重定位（2026-09-13 收口，二段确认文案切换场景，详见 [§4.195 独立文档](04-195-tip-content-resize-adaptive-reposition.md)）

- **背景与根因**：在 `ConfirmTrashButton` 等具备「二段确认」交互的控件中，用户点击后 Tip 悬停文案由「删除」（2字）原位切换为「再点击一次停止任务并删除」（13字），3 秒后复原。由于鼠标未移出，Tip 保持 `visible` 未卸载，此前定位逻辑仅在初次显示与窗口 scroll/resize 时触发，导致浮层依然沿用旧的窄尺寸坐标，浮层与指示箭头严重脱节悬空；
- **`useLayoutEffect` 绘制前重算锚定**：在 `Tip.tsx` 引入 `useLayoutEffect` 监听 `[content, visible, side, align]`，在 DOM 绘制上屏前按最新 `offsetWidth / offsetHeight` 同步调用 `calcPosition` 重算坐标；
- **坐标全等保活阻断重渲染循环**：在 `setPos` 中严格比对 5 维几何属性，全等时保留旧 `prev` 对象引用，阻断「新 pos $\to$ 重渲染 $\to$ 再触发」的死循环；
- **单测保障**：`Tip.test.tsx` 补充宽/窄/宽文案动态切换测试，4/4 全绿通过。

## 折行内联元素按「指针所在行片段」锚定（2026-09-17 收口，纯决策真源 `src/shared/tooltipAnchor.ts`）

- **背景与根因**：可换行内联元素（正文里折成两行的链接、行内路径 chip）的 `getBoundingClientRect()` 返回**所有行片段的并集矩形** —— 横跨整段文字宽度，居中后 tip 飘到段落中部、悬在无关文字上方（实测：链接 `03-architecture.md` 折行后 tip 落在整段中间而非指针那一行）。
- **纯逻辑真源**：`pickAnchorRectIndex(rects, pointer, preferredIndex)` 优先级 = 指针命中的片段 → 上一帧片段（滚动/重排后指针落在亚像素缝隙里时保持锚定不跳）→ 离指针最近片段 → 首片；空 rects 返回 -1 由组件回落并集矩形。DOM 读取留在组件侧，决策纯函数可单测。
- **组件接线（`Tip.tsx`）**：`resolveAnchorRect` 用 `el.getClientRects()` 逐行片段 + `pointerRef` 指针坐标；滚动/重排/指针跨行移动经 rAF 节流重定位；`pointerStillInside()` 判定指针已不在触发元素上（元素被 React 换走 / 列表重渲染）时收起，不再悬在原地。
- **测试**：`src/shared/tooltipAnchor.test.ts` 8 例（isPointInRect 边界、nearestRectIndex 取最近、命中优先 / 缝隙回退 / 越界忽略 / 无指针取首片 / 空列表 -1 / 单片恒 0 等价旧行为）；`Tip.test.tsx` 新增 3 例（折行锚定不再用并集、同元素内换行重锚、指针离开即收起）。

## 可交互浮层（interactive）与视口自适应内部滚动（2026-09-28 收口，详见 [§4.278 独立文档](04-278-interactive-tooltip-bridge-and-workspace-folder-scroll.md)）

- **背景与根因**：工作区悬浮目录窥探（`WorkspaceFoldersTip`）包含多达 15+ 物理目录，旧实现 Portal 节点写死 `pointerEvents: 'none'`，且触发元素 `pointerleave` 时无宽限立即关闭（4px 物理间隙导致指针移向浮层必被判定为离开），造成浮层无法移入、滚轮无法接收、长列表被视口截断且滚不到。
- **opt-in `interactive` 模式**：
  - 存量 60+ 处普通 Tooltip 维持默认 `false`（`pointer-events: none` 绝不挡点击）；
  - 开启 `interactive: true` 后：浮层展开态改 `pointerEvents: leaving ? 'none' : 'auto'` 接管指针与滚轮（离场动画放行防遮挡）；触发元素 pointerleave 挂载 180ms 间隙穿越宽限（`PANEL_GRACE`），进入浮层撤销收起保持展开，离开浮层方收起；浮层内部滚轮滚动豁免（不误判为页面滚动而收起或重锚）；
  - `calcPosition` 主轴二次视口夹紧防止超高探出屏幕，并通过 CSS 变量 `--tip-avail-h` 下发到视口边缘的可用高度；
  - 侧栏 `WorkspaceGroup` 接入 `interactive`，内部列表升级为 `maxHeight: min(15rem, calc(var(--tip-avail-h, 15rem) - 16px))` 结合 `overflow-y-auto overscroll-contain scroll-quiet` 自适应静默滚动。
- **测试**：`Tip.test.tsx` 扩充至 12 例全绿，经契约 203 可失败性反例自检；`Sidebar.grouping.test.tsx` 扩充至 28 例全绿；真实 Chromium 离屏探针 `scripts/_ws-tip-probe.cjs` 10 项断言 PASS（含 300px 矮视口几何实测）。

## 悬浮提示卡死与外部点击关闭收口（2026-11-15 追加，功能设计遗漏补齐）

- **背景与根因**：用户反馈「有时候左侧菜单的 tip 会卡住，我鼠标 clickoutside 了还存在」。核对确认属**功能设计遗漏**：`Tip` 的收起链路只挂在触发元素的 `pointerleave` 上 —— 浏览器在窗口切换、拖拽区吞事件、侧栏行重排（React 换走节点）时会漏派发 `pointerleave`，此时提示浮层永久滞留；同时外部点击关闭**只对 `pinOnClick` 锁定态注册**（`useEffect` 内的 `document` 捕获 `pointerdown`），普通截断提示、`interactive` 浮窗与 `pinOnClick` 悬停预览态都没有 click-outside 出口，用户点页面别处提示也不消失。
- **改法（`src/renderer/src/components/Tip.tsx`）**：
  - **① 活跃注册表（模块级 `activeTipEntries: Set` + `syncGlobalTipListeners()`）** —— 只在至少一个 Tip 处于「待触发（pending）」或「可见」态时才挂载 `document` 捕获 `pointerdown` / `pointermove`、`window` `blur`、`document` `visibilitychange` 与 `window` 捕获 `scroll`；登记在 `show()` 与 `pinOnClick` 升格锁定时**同步**完成（不经 `useEffect`），消除「首帧 effect 未跑 → 用户已点击外部」的时间窗；密集会话列表零空转（无活跃 Tip 时不挂任何全局监听）。
  - **② 外部点击即收起，且不劫持宿主交互** —— 外部 `pointerdown` 走 `hideImmediate()`；**不调用** `stopPropagation()` / `preventDefault()`，外部按钮的 `pointerdown` / `click` 处理器照常触发（`DotMenu`、`PopoverSurface`、会话行等浮窗与点击零回归）。落在 `interactive` 浮层内部、或落在 `pinOnClick` 触发元素本体的点击**不**收起（浮层内可点选/划选复制、再次点击触发器切锁定态仍按契约 136 走）。
  - **③ 指针位置兜底校准** —— `document` 捕获 `pointermove`：指针既不在触发元素、也不在 `interactive` 浮层内时判定为「`pointerleave` 已漏派发」，立即收起；`interactive` 已展开且正处于 180ms 跨越间隙宽限（`PANEL_GRACE`）内时**保留**既有宽限计时器，不抢先瞬关也不续命。
  - **④ 失焦与可见性** —— `window` `blur`（切窗口）与 `document` `visibilitychange`（隐藏）时收起（`pinOnClick` 锁定态除外，它本就该常驻）。
  - **⑤ 待触发期不留幽灵** —— `show()` 重设 `enterTimer` 前清旧定时器；定时器回调校验 `hoveredRef`、`el.isConnected` 与 `display/visibility`，触发器已被换走或不可见则放弃弹；`pointercancel`（系统手势打断）立即收起；待触发期的滚动若指针已不在触发元素上则取消弹层。
  - **⑥ `disabled` / 空 `content` 收口** —— `suppressed = disabled || !content` 为真时同步清理可见态 / 悬停态 / 定时器，避免菜单关闭或 `disabled` 恢复 `false` 后提示「复活」。
- **关键文件**：`src/renderer/src/components/Tip.tsx`、`src/renderer/src/components/Tip.test.tsx`。
- **测试**：`Tip.test.tsx` 新增 5 例（漏派发 `pointerleave` 时 click-outside 立即关闭且不拦截外部按钮点击 · 待触发定时器可被 click-outside / 重复进入+离开 / `blur` / `pointercancel` / 滚离取消 · `document` `pointermove` 兜底收起 · `interactive` 浮层穿越间隙与内部点击/滚动仍保持展开 · `disabled` 切换不复活），定向 6 文件 **66 例全绿**（`Tip` 17 + `SettingRow` 6 + `SessionCard.origin` 2 + `Sidebar.rowActions` 8 + `Sidebar.grouping` 30 + `Sidebar.narrow` 3）；`npm run typecheck:web`（含 `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard`）通过，`npm run lint` 基线外无新增违规。按契约 417 **未跑全量**。**待用户实测**：左侧会话行长标题提示卡住后点外部区域应立即消失；工作区目录浮窗（`interactive`）与设置页 ⓘ 锁定说明（`pinOnClick`）仍可正常点选、滚动与外部点击收起。
- **行为口诀**：**「提示永不滞留，外部一点即收；浮窗内部照旧，宿主点击不被吞」**。

## 视觉规范

- **色板**：背景 `var(--bg-panel)`、边框 `var(--line)`、文字 `var(--ink)`，与项目其他 popover/菜单/dialog 同族，主题切换自动跟随。
- **尺寸**：`padding 4px 8px`、`fontSize 12px` / `lineHeight 1.4`、`borderRadius 6px`、`boxShadow 0 2px 8px rgba(0,0,0,0.12)`，暗色主题阴影自然加重。
- **`max-width`**：默认 `280px` + `word-break: break-word`（长句/多行场景折行）；支持通过 `maxWidth` prop 自定义（如 380px）；`nowrap` 时取消宽度上限、`white-space: nowrap` 强制一行。
- **箭头色**：与 tooltip 同 `var(--bg-panel)` 描边，视觉与边框融合为单一边框，5px 三角不喧宾夺主。

## 实现

- 组件：`src/renderer/src/components/Tip.tsx`（核心组件，纯 portal + 定位 + 状态机）；
- CSS：`src/renderer/src/styles/index.css`（`tip-in` / `tip-out` keyframes + `--tip-dy/--tip-dx` 自定义属性驱动方向）；
- 验证：`npm run typecheck` 双配置通过；专项单测 `src/renderer/src/components/Tip.test.tsx` 折行锚定新增 3 例（折行内联元素按「指针所在行片段」锚定、指针在同一折行元素内换行移动时重锚、指针已不在触发元素上时收起）全绿，连同既有 4 例（`maxWidth` / `onlyOverflow` 门禁 / `delay={500}` 计时 / 内容尺寸变化自适应重定位）共 7 例通过。

## 相关

- §4.37 页面过渡动画体系（`useOverlayTransition` / `useMenuAnimation`）—— 同源 useLayoutEffect / portal / 动画类 will-change 收口；
- §4.11 主题与窗口（CSS 变量与色板）；
- §4.22 品牌 loading 动效（会话状态图标统一映射，Tip 不承担 loading 语义）。
- §4.278 桌面端工作区悬浮目录列表可交互滚动与 Tip 浮层 hover 桥接体系。
