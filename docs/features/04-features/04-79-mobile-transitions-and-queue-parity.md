# 4.79 手机端全场景优雅过渡动画体系 · TopRails 等待队列桌面化 · 边距规范收敛 · 统计行单行自适应收口

## 1. 概述与背景

本模块聚焦手机端（PWA `mobile/`）的视觉质感、动效平滑度与桌面端交互范式同构，全面消除移动端各处的瞬变硬切，并收口等待发送队列与回合统计行的排版与设计遗漏：

1. **全场景优雅过渡动画体系**：彻底消除页面路由切换、底部导航显隐、Toast 消失、回到底部悬浮钮、上下文用量卡与思考深度选择器弹层关闭时的瞬变硬切，全面补齐 `useEnterLeave` 状态机与进出场 keyframes。
2. **TopRails 等待发送队列桌面化同构**：将手机端等待队列从粗糙的行内块升级为桌面 TopRails 同款窄行条卡（贴输入卡上方、比输入卡窄一行），补齐 `rail-in/out` 进离场、`.collapsible` 展开合拢、`queue-row-in` 行入场、`queue-bump` 头部 accent 高光闪烁及跨会话基线同步。
3. **边距规范收敛**：将会话页与首页的内容区边距从 `px-3`（12px）统一收敛为 `px-4`（16px），与全局悬浮 FAB（`right-4`）及弹层规范建立统一的垂直视觉基准线。
4. **回合结束统计行单行自适应收口（功能设计遗漏收口）**：针对用户反馈「手机端任务结束的统计和按钮操作有时不在同一行」的问题，消除 `flex flex-wrap` 导致的换行错位，采用单行 nowrap + ResizeObserver 动态等比缩放，确保按钮与统计永驻同行且不截断丢数据。

---

## 2. 详细设计与实现

### ① 手机端全场景优雅过渡动画体系（消除所有瞬变硬切）

- **页面级路由切换动画（`App.tsx` / `index.css`）**：
  - **深层页面推入（`page-push`）**：进入更深层视图（首页 `#home` → 会话页 `#session/:id` 或 设置页 `#settings`）时，外层容器挂载 `.page-push` 动画（自右推入 `translateX(32px)` + 淡入，200ms，`cubic-bezier(0.32, 0.72, 0, 1)`），提供明确的层级深度感知。
  - **返回首页平滑淡入（`page-in`）**：返回首页时保持纯 opacity 淡入（160ms）——**刻意不用 transform**，避免动画期间 transform 将 fixed 后代（首页右下角常驻金色 ✦ FAB、Sheet 遮罩等）变为相对动画元素定位而导致瞬间坐标跳动。
- **底部导航栏平滑显隐（`App.tsx` / `index.css`）**：
  - 使用 `useEnterLeave(showBottomNav, 200)` 状态机管理；
  - 离开首页时播放 `.navbar-out`（向下平移 100% + 淡出）离场动画，播完后再安全卸载 DOM；进入首页时播放 `.navbar-in`（向上平移淡入 200ms）。
- **Toast 提示离场动画与快照续显（`App.tsx` / `index.css`）**：
  - 原实现：Toast 在 2.5s 定时器触发清空 store 后，DOM 瞬间硬切消失，体感突兀。
  - 修复：接入 `useEnterLeave(!!toast, 160)` 进离场状态机，配合 `lastToastRef` 缓存最后一条非空文本。当 store 中 toast 置为 null 时，DOM 保持渲染并播放 `.pop-out` 缩放淡出动画（160ms），动画结束后再卸载。
- **「回到底部」悬浮钮组件化与动画隔离（`SessionPage.tsx` / `BackToBottom`）**：
  - 抽离独立组件 `BackToBottom`，接入 `useEnterLeave(show, 150)` 状态机；
  - **定位与动画分离**：外层 `<span>` 负责绝对定位（`bottom-3 left-1/2 -translate-x-1/2`），内层 `<button>` 承担 `pop-in` / `pop-out` 动画——彻底解决 CSS keyframes 内的 `transform` 覆盖元素原有 `-translate-x-1/2` 导致按钮进出场时横向跳位的 bug。
- **选择器与信息卡离场补齐（`SessionToolbar.tsx`）**：
  - **ContextRing 信息卡**：接入 `useEnterLeave(open, 160)`，关闭时遮罩播放 `overlay-out`，卡片播放 `pop-out`（此前直接卸载）。
  - **EffortPicker 思考深度选择器**：弹层接入 `useEnterLeave(open, 160)`，关闭时播放 `overlay-out` + `pop-out` 平滑离场。
- **加载态与提示卡进场淡入（`SessionPage.tsx` / `HomePage.tsx`）**：
  - 会话同步加载态、会话缺失宽限期翻转、目录未信任确认卡 `trustAsk`、输入框图片附件条等均挂载 `view-enter` 淡入动画。

### ② TopRails 等待发送队列桌面化同构（`SessionPage.tsx` / `index.css`）

- **视觉范式对齐桌面**：
  - 样式改为贴在输入框卡片正上方（`mb-1`）、横向稍窄于输入框卡片（`mx-1`），采用 `rounded-xl border-line bg-panel` 独立行条卡；
  - 头部展示 `⏳ 等待发送 · N` 徽标、折叠/展开指示箭头及一键清空垃圾桶按钮。
- **进离场与快照续显**：
  - 队列从 0→N 条时播放 `.rail-in` 向上滑入淡入（180ms）；
  - 队列清空（发送/删除）时接入 `useEnterLeave(queued.length > 0, 180)`，利用 `lastQueueRef` 快照在离场期间续显内容，平滑播放 `.rail-out`（180ms）收起后再卸载。
- **明细展开/收起手风琴动画**：
  - 队列明细列表使用 `.collapsible`（CSS `grid-template-rows: 0fr↔1fr` 200ms 平滑过渡），点击头部条即可平滑展开/折叠。
- **行入场与头部反馈动效**：
  - 新增消息入队时，明细行播放 `.queue-row-in` 从上方滑入淡入（180ms）；
  - 头部条监听队列长度递增，通过 key 计数重挂触发 `.queue-bump`（520ms 背景闪烁 accent 高光），提供清晰的入队视觉反馈。
- **跨会话基线同步（防止串台与误闪）**：
  - 在 `SessionPage` 的切换会话重置链路中，显式同步 `lastQueueRef.current` 与 `prevQueueLenRef.current` 为新会话的队列数据，杜绝跨会话残留快照串显以及会话挂载时误触发 bump 闪烁。

### ③ 内容区边距规范统一收敛（`SessionPage.tsx` / `HomePage.tsx`）

- 会话页头部、消息列表滚动区、输入区底部容器，由原先分散的 `px-3`（12px）统一调整为 `px-4`（16px）；
- 首页 Tab 切换条、搜索展开行、会话/定时任务列表内容区同样统一为 `px-4`；
- 全应用建立统一的 16px 视口内边距规范，与右下角常驻 FAB（`right-4`）及弹出 Sheet 建立视觉对齐基准。

### ④ 回合结束统计行单行自适应收口（功能设计遗漏收口，`TurnParts.tsx`）

- **问题根因**：
  - 用户反馈手机端任务结束的统计和按钮操作有时不在同一行里。
  - 排查确认手机端 `TurnStats` 原实现容器为 `flex flex-wrap`，且整段统计文本（`↑ … · ↓ … · t/s · 用时`）是一个整体单个 flex span 项；
  - 数字长短随缓存命中率（如 `(96.7%)`）、t/s、长耗时（如 `18m 11s`）动态变化。当总宽超出一行时，flex-wrap 把整个统计文本块整体折到第二行；而在较短数字下又刚好同行，导致时有时无的错位感；
  - 桌面版 `TurnStats` 早已是单行 `flex` 不换行口径，手机端属移动端窄屏排版未做单行自适应规划的功能设计遗漏。
- **收口方案**：
  1. **单行 nowrap 与段间距收敛**：容器彻底取消 `flex-wrap` 换行，统计项段间距由原先的 `gap-x-1.5` + 空格·（段间距宽达 ~19px）收紧为 `gap-x-1` + 裸 `·`（段间距紧凑收敛至 ~11px），复制结论、复制回答、信息卡按钮与统计内容永驻同行。
  2. **ResizeObserver 动态等比缩放**：引入 `useLayoutEffect` + `ResizeObserver` 动态量算外层容器可用宽度（`wrap.clientWidth`）与内层统计文本实际布局宽度（`stats.offsetWidth`）；当内容超宽时，自动计算缩放系数 `scale = Math.min(1, avail / need)`（防抖阈值 `< 0.002` 避免重渲染微震），通过 `transform: scale(scale)` 配合 `transformOrigin: 'left center'` 与外层 `overflow-hidden` 兜底进行无损等比缩小。窗口旋转或 token 数据增长时自动重算，回到可用宽度即刻恢复 1:1 原始字号，确保极端窄屏下内容完整展示、绝不折行、绝不截断丢数据。
  3. **信息卡层级隔离**：将详细用量信息卡移至单行统计行外层下方独立展开，避免受单行 nowrap 容器尺寸约束。

### ⑤ TopRails 队列展开箭头与拖拽排序手柄同轴对齐（功能设计遗漏收口，`SessionPage.tsx`）

- **问题根因**：
  - 用户实操截图反馈「手机端排队队列的展开按钮要和消息排序按钮对齐」；
  - 排查确认头部展开按钮原直接裸放 `<ChevronRight size={12} />`（无外包容器，左起距卡片边框 12px，SVG 中心 X=18px），且右侧间距为 `gap-2`（8px）；
  - 列表项首位的拖拽排序手柄使用了 `<button className="p-0.5"><GripVertical size={13} /></button>`（带有 2px 内边距，按钮总宽 17px，手柄 SVG 中心 X=20.5px），且右侧间距为 `gap-1.5`（6px）；
  - 二者在 X 轴上存在 2.5px 的物理错位，视觉上展开箭头明显靠左、排序手柄靠右，且展开后「等待发送 N」标题与消息文本的左起基准线也产生 3px 错位；
  - 属移动端 TopRails 队列头部展开按钮只按裸图标规划、未与列表项拖拽手柄建立「统一定宽居中插槽 + 一致间距」规划的功能设计遗漏与样式收口。
- **收口方案**：
  1. **统一定宽居中插槽（`20px`）**：头部展开 Chevron 外层包裹 `<span className="flex h-5 w-5 shrink-0 items-center justify-center">`；列表项拖拽手柄按钮统一为 `flex h-5 w-5 shrink-0 cursor-grab items-center justify-center self-center rounded active:opacity-60`；
  2. **像素级同轴对齐**：两处插槽均位于 `px-3`（12px）容器首位，宽度均为 20px，图标在槽内绝对水平居中，展开 Chevron 与六点拖拽手柄的纵向中心轴（X=22px）100% 重合；
  3. **文字起点基准对齐**：头部与列表项统一采用 `gap-1.5`（6px），使得「等待发送 N」标题与下方每条消息内容的左边缘完全垂直对齐（X=38px）；
  4. **规范沉淀**：已作为第 10 条强制规则沉淀至 `AGENTS.md`「移动端无硬线/无生硬嵌套框一体化规范」。
---

## 3. 关键改动文件清单

- **`mobile/src/styles/index.css`**：
  - 新增 `.page-push` 页面入场推入动画（`page-push-in` 200ms）；
  - 新增 `.navbar-in` / `.navbar-out` 底部导航栏进出场动画；
  - 新增 `.queue-row-in` / `.queue-bump` / `.rail-in` / `.rail-out` 发送队列桌面同构动效体系。
- **`mobile/src/App.tsx`**：
  - 路由容器接入 `page-push`（进入深层页面）与 `page-in`（返回首页）；
  - 底部导航栏接入 `useEnterLeave` 状态机；
  - Toast 接入进离场状态机与快照续显。
- **`mobile/src/pages/SessionPage.tsx`**：
  - 队列框重构为桌面 TopRails 同款窄行条卡结构与动效；
  - 抽离 `BackToBottom` 进离场悬浮钮；
  - 会话页各区块边距收敛为 `px-4`；
  - 会话加载态与附件条补充 `view-enter`。
- **`mobile/src/pages/HomePage.tsx`**：
  - 内容区、Tab 条、搜索行边距收敛为 `px-4`；
  - 目录未信任卡 `trustAsk` 补充 `view-enter`。
- **`mobile/src/components/SessionToolbar.tsx`**：
  - `ContextRing` 上下文用量卡与 `EffortPicker` 思考深度弹层接入 `useEnterLeave` 离场动画。
- **`mobile/src/components/TurnParts.tsx`**：
  - `TurnStats` 重构为单行 nowrap + ResizeObserver 动态等比缩放自适应体系，信息卡外置。

---

## 4. 验证与测试

- **构建验证**：
  - 执行 `mobile/` 独立构建：`npm run build`（`tsc --noEmit -p tsconfig.json && vite build`）通过，313 模块打包 0 错误；
  - 根目录类型检查：`npm run typecheck`（node + web 双配置）零错误。
- **交互验证**：
  - 页面路由在首页与会话/设置间往返，推入淡入平滑无跳闪，首页 FAB 坐标稳定；
  - 底部导航栏与 Toast 倒计时结束时平滑退场，无硬切；
  - 等待发送队列新增消息闪烁高光、折叠展开平滑过渡、切会话无串台；
  - 回到底部按钮进出场平滑且无横向跳位；
  - 回合统计行在各类长短数字与超窄视口下始终保持单行，缩放平滑无折行：
    | 用例场景 | 内容宽 | 可用宽 | 渲染结果 |
    |---|---|---|---|
    | 典型长文本（↑ 1679k (97.6%) · ↓ 23.1k · 20.3 t/s · 18m 58s） | 254px | 289px | **1:1 单行**（间距收紧后直接放下无需缩放） |
    | 极端长文本（已停止 · ↑ 4791k · ↓ 22.5k · 22.3 t/s · 16m 49s） | 297px | 289px | **scale 0.973 单行**（微幅缩放，字迹完全清晰） |
    | 320px 极端老设备视口 | 254px | 219px | **scale 0.862 单行**（等比自适应，永不折行/丢字） |

> [← 返回总览](../index.md)
