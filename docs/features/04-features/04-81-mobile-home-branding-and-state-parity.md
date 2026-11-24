# 4.81 手机端首页品牌化与拉霸动效 · 首屏占位态 · 会话转场平滑化 · 状态徽章对齐

## 0. 首页 / 卡片 / 组头 / 搜索活跃态同源（2026-11-25 追加，功能设计遗漏收口 · 契约 681）

背景与判据：手机首页卡片、折叠组头与搜索面板此前各自拼装运行态（`status === 'running'` / `dispatching` / `digests.bg` / `mobileRaceHintForSession`），与桌面侧栏、自动任务选择器口径不一；`HomePage.isSessionActive`（分页豁免）还把 `error` 一并算作活跃、并逐会话重复调两次 `mobileRaceHintForSession`。收口到双端共用的 `@shared/sessionActivity` 裁决核与手机端 `useSessionActivity` 签名订阅层（详见 [index.md](../index.md) 与 [00-changelog.md](../00-changelog.md) 同日条目）：

- **① `SessionCard`** —— 删除 `dispatching` / `digests` / `raceViewModels` 本地拼装，改读 `useSessionActivity(session.id)` + `useHostRaceSummary`：`busy = activity.isRunning`、`raceAwaiting = displayPhase === 'awaiting' && source === 'race'`、`engineStarting = displayPhase === 'starting'`、`bgRunning = activity.bgRunning`；左滑归档闸口走共享 `isSessionArchiveBlocked`（`dispatching: activity.inFlight`、`raceActive: activity.raceActive`），且 `locked` 分支前置（锁定会话仍走独立锁定提示，不并入忙态阻尼墙）；行内「继续处理」只在 `!isSessionTurnActive && status !== 'starting' && !busy && !bgRunning && !raceAwaiting` 时出现，赛马待决策 / 后台活跃不被当成可恢复回合。
- **② `PositionGroupHeader`** —— 折叠态星轨只认 `activity.isRunning`（赛马待决策 / 被打断不转），右侧状态微点认 `isAwaiting || isError || isInterrupted`；删除整张 `raceViewModels` 订阅。
- **③ `HomePage`** —— `isSessionActive`（超出默认展示数的活跃会话豁免）= `isRunning || isAwaiting || isInterrupted`（`error` / `starting` / `idle` 不再豁免）；`sortSessions(..., activities)` 的 `rankOf` 优先取快照 `rank`，赛马家族时间冒泡改由 `useMobileHostRaceActiveAt()` 只提供 `activeAt`；删除循环内重复的 `mobileRaceHintForSession` 调用。
- **④ `RaceStatusPill` / `sessionTree` / `SearchSheet`** —— `mobileRaceHintForSession` / `raceHostSignals` 实现体上提到 `@shared/sessionActivity`，本模块只保留同名 re-export；`raceFamilyUniverse` / `sortSessions` 接受 `number | RaceSortSignal` 两种等价输入；搜索面板同接 `useMobileHostRaceActiveAt()`。
- **验证** —— 手机端定向 `SessionCard.bgBadge.test.tsx` / `RaceStatusPill.test.ts` / `sessionTree.test.ts` / `HomePage.interrupted.test.tsx` **4 文件 59 例全绿**（收尾复核）；`arch-budget-guard` 新增越界 0（`HomePage.tsx` 语句与分支净减）。首页真实观感与分页豁免**待用户实测**。

## 1. 概述与背景

本模块聚焦手机端（PWA `mobile/`）首页品牌质感、连接状态反馈、页面级转场流畅度以及会话状态徽章规范的系统收口，解决多处功能设计遗漏与视觉体验断裂：

1. **首页顶部大标题品牌化与连接态拉霸动效**：首页 `sessions` tab 顶部大标题从生硬的「会话」文字升级为品牌 Logo（`BrandMark` 24px）+ "CyberSlots" 品牌名（底部导航栏已有「会话」tab，顶部无需重复文字）；并在连接建立中（`connecting` / `reconnecting`）将 Logo 动态切换为 24px `BrandHero` 循环拉霸动效，实现连接状态的直观视觉反馈。
2. **首屏未就绪态品牌拉霸占位与空状态收口（功能设计遗漏收口）**：刚打开手机端或重连时，会话列表数据尚未就绪（`!sessionsLoaded`）即误报「暂无会话」——增加未就绪状态拦截，居中展示 `BrandHero` 56px 拉霸动效与错峰入场状态文案（「正在连接桌面…」/「正在同步会话…」）；修正 Empty 空状态组件误用 idle 绿点为静态 Logo。
3. **页面级深层推入与首屏消息平滑落位**：优化从首页列表点击进入会话的转场手感，采用原生 push 质感的 `page-push` 转场（向左平移 32px + 淡入）；消息列表首次加载落位整组挂载 `view-enter` 上浮淡入，消除数据到达时的硬切跳突感。
4. **会话状态徽章对齐桌面规范（功能设计遗漏收口）**：桌面侧栏对空闲会话仅显示时间、不展示圆点；手机端此前把 `idle` / `closed` 绘制为绿点属于移植偏差——全面对齐桌面规范，空闲态不展示徽章，仅保留进行态、等待操作、出错与打断等异常/进行态徽章。
5. **会话卡片元信息行精简**：移除元信息行中冗余的引擎文字名称及点分隔符（where · what · when 简化为 where · when），引擎类型由左侧 40px 圆片图标直观展示。
6. **首页长列表展开折叠防抖（scrollbar-gutter 恒定槽位）**：展开项目分组时列表超出视口触发垂直滚动条，Blink 引擎因自定义滚动条（`::-webkit-scrollbar` 4px）将 overlay 降级为占位式排版，导致容器可用宽度收缩 4px~7px、project 栏目与会话卡片右边缘向左抽动（Layout Shift）——常驻锁定 `scrollbar-gutter: stable` 搭配 `pl-4 pr-3` 对称呼吸留白补偿，实现展开折叠零宽度差。

---

## 2. 详细设计与实现

### ① 首页顶部大标题品牌化与连接态拉霸动效（`HomePage.tsx`）

- **顶部大标题重构**：
  - `sessions` 分区原本显示文字「会话」——底部导航栏已常驻「会话」tab，顶部大标题重复显示文字语义重叠。
  - 替换为 `BrandMark`（24px）+ `<span className="font-semibold tracking-tight">CyberSlots</span>`，赋予首页明确的品牌形象。
- **连接态动态拉霸动效（`connWorking`）**：
  - 订阅 `connState = useRemoteStore((s) => s.connState)`，计算 `connWorking = connState === 'connecting' || connState === 'reconnecting'`。
  - **首连 / 重连中**：渲染 `<BrandHero key="hero" size={24} className="title-swap shrink-0 self-center" />`，播放 3.2s 循环拉霸动效（拉杆下压 100° → 弹性回弹 → 机身微震 → 三星逐颗点亮 → 齐亮熄灭），直观呈现「正在拉取连接」；
  - **已连接 / 掉线**：切回静态金色 `<BrandMark key="mark" size={24} className="title-swap shrink-0 self-center" style={{ color: 'var(--accent)' }} />`，通过 `title-swap` 动画平滑淡入切换。

### ② 首屏未就绪态品牌拉霸占位与空状态收口（`HomePage.tsx`）

- **问题根因（功能设计遗漏）**：
  - 此前会话列表区仅通过 `filtered.length === 0` 判定空状态，把「数据还在连接/同步拉取中」与「会话列表为空」混为一谈，导致冷启动进入应用时列表区必定闪现「暂无会话」错误提示，破坏使用预期。
- **状态机分流拦截**：
  - 引入 `sessionsLoaded` 状态守卫：
    1. **`!sessionsLoaded`（未就绪态）**：居中展示 `BrandHero`（56px，`hero-in` 进场动效）+ 错峰入场文案，根据连接状态显示「正在连接桌面…」（`connWorking`）或「正在同步会话…」；
    2. **`sessionsLoaded && sessions.length === 0`（真·空状态）**：显示 `Empty` 引导组件「暂无会话」；
    3. **`sessionsLoaded && filtered.length === 0`（搜索无匹配）**：显示「无匹配会话」。
- **Empty 空状态组件修复**：
  - 原实现误用 `<StatusBadge status="idle" />`（绿点）作为空状态装饰图标；
  - 修正为静态品牌图标 `<BrandMark size={22} style={{ color: 'var(--ink-faint)' }} />`，消除状态歧义。

### ③ 页面级深层推入与首屏消息平滑落位（`App.tsx` / `index.css` / `SessionPage.tsx`）

- **方向感知的页面路由转场（`App.tsx` / `index.css`）**：
  - **深层页面推入（`page-push`）**：首页 `#home` → 会话详情 `#session/:id` 或 设置页 `#settings` 时，路由容器挂载 `.page-push`（自右平滑推入 `translateX(32px)` + 淡入 200ms，`cubic-bezier(0.32, 0.72, 0, 1)`），提供原生移动端 Push 转场手感；
  - **返回首页平滑淡入（`page-in`）**：返回首页时保持纯 opacity 淡入（160ms）——刻意不用 transform，避免动画期间 transform creating containing block 导致首页 fixed 定位后代（金色 ✦ FAB、Sheet 遮罩等）发生坐标跳动。
- **首屏消息落位平滑化（`SessionPage.tsx`）**：
  - 消息列表渲染容器增加 `key={`${sessionId}-${tailLoaded}`}` 并挂载 `.view-enter` 类名；
  - 会话消息首次从主进程拉取到达或切换会话重填时，整组消息轻微上浮（`translateY(4px)` → `0`）并淡入，消除数据到达时瞬间蹦出硬切的割裂感。

### ④ 会话状态徽章对齐桌面规范（`StatusBadge.tsx` / `SessionCard.tsx` / `SessionPage.tsx`）

- **规范对齐与判定收口**：
  - 桌面端侧栏规范（`Sidebar.tsx:1271`）中，空闲会话（`idle` / `closed`）直接展示相对时间文本，不占用圆点指示位；手机端此前将 `idle`/`closed` 绘制成绿色圆点，属于移植时的规范理解偏差。
  - `StatusBadge` 组件中移除 `idle` 和 `closed` 状态渲染分支（直接返回 `null`）；
  - 仅在以下异常或进行态时展示徽章：
    - `running` / 投递在途：左侧引擎图标外圈星芒轨道 + 活动行流光；`starting`：桌面端展示静态金点，手机端列表一律不绘制指示图标（用户决策：移动端无人关注引擎握手进度，消除视觉噪音）；
    - `awaiting`：黄问号呼吸动画（`CircleHelp` + `animate-pulse`）；
    - `interrupted`：琥珀色静态圆点；
    - `error`：红色静态圆点。
- **解耦引擎启动态与对话进行态（2026-09-11，功能设计遗漏与状态语义收口）**：
  - **排序权重分流（`HomePage.tsx`）**：`statusRank` 将 `starting` 移出第一梯队，仅 `dispatching || s.status === 'running'` 才享受 rank 0 置顶；
  - **卡片视觉分流（`SessionCard.tsx`）**：定义 `engineStarting = session.status === 'starting' && !conversationBusy`，单独出现时仅在标题前渲染 6px 静态金点，剥离左侧引擎图标引力星轨公转动效与活动行文字流光；
  - **归档拦截提示精准分流（`SessionCard.tsx` / `i18n`）**：滑动归档拦截保留，拦截提示由笼统的「会话进行中」分流为「引擎启动中，暂不能归档」（`archiveStartingToast`，中英双语）。
- **手机端会话列表移除引擎启动态金点指示（2026-09-12，视觉降噪与跨端分流收口）**：
  - **卡片移除金点（`SessionCard.tsx`）**：用户反馈手机端会话列表卡片在 `starting` 状态下出现的 6px 金色圆点易与未读消息或进行中任务混淆，产生不必要的视觉噪音；直接移除标题行中的 `engineStarting` 金点渲染分支，手机端列表纯 `starting` 态静默呈现、不绘制任何状态图标；
  - **规范与守卫注释同步（`StatusBadge.tsx` / `SessionCard.tsx`）**：`StatusBadge` 顶部注释明确「`starting = 引擎启动态，手机端一律不绘制指示图标（用户决策，勿把桌面金点移植回来）」；`SessionCard.tsx` 植入防破坏守卫注释锁定该口径；
  - **功能与跨端口径保持**：左滑归档拦截（`archiveBlocked`）与「引擎启动中，暂不能归档」Toast 提示完整保留；会话详情页顶栏 `⟳ 启动中` 胶囊与发送在途 BrandSpinner 保持不变；桌面端侧栏与总控台静态金点保持不变。
- **后台任务挂起收归左侧引擎圆片星轨环（2026-10-29 追加，功能设计遗漏收口，详见 [04-339-dual-end-background-running-lane-and-orbit-parity.md](04-339-dual-end-background-running-lane-and-orbit-parity.md) 与 [00-changelog.md](../00-changelog.md) / [index.md](../index.md) 同日条目）**：回合已收尾但引擎侧后台任务仍存活/待接续的会话（判据唯一真源 `@shared/boardSessions.isBackgroundRunning`，仅 `idle`/`closed` 且计数非零），此前在标题行正前方塞了一颗 13px `BrandSpinner`（照搬桌面窄行表达），把标题往右顶、破坏列表标题列左对齐；而手机端自有的左侧引擎圆片体系本就是前台在跑的专属表达位。现状：**① 动效位收归左侧圆片** —— `bgRunning` 与前台 `busy` 共用同一个星轨公转轨道（`ring-accent/35` + `AgentOrbitRing`），标题行不再挂任何 spinner；**② 与前台的区分** —— 只由「正在做什么」行是否流光承担（真实回合 `conversationBusy` 才流光，后台挂起保持静态弱墨）；**③ 徽章组件回归单一职责** —— `StatusBadge` 删除 `bg` / `label` 入参与品牌三星分支，只承载异常/待介入态（黄问号 / 红点 / 琥珀点）；**④ 排序与组头同源** —— 「进行中优先」下后台挂起与前台在跑同梯队（`awaiting`/`error` 仍按自身状态优先、不越权），位置组组头折叠星轨同步点亮。

### ⑤ 会话列表卡片元信息行精简（`SessionCard.tsx`）

- 会话卡片左侧已常驻 40px 圆形引擎浅底图标（`EngineIcon`），元信息行中的引擎文字名（如 `· codex`）属于重复信息；
- 移除引擎文字名称与点分隔符，卡片元信息行结构收敛为 **where · when**：
  - **where**：文件夹图标 + mono 10.5px 工作区基名 + 多根工作区 `+N` 徽标；
  - **when**：相对时间右对齐。


### ⑥ 移动端长列表滚动条槽位恒定防抖与对称呼吸留白（`HomePage.tsx` / `ArchivePage.tsx` / `index.css`，2026-09-12 收口）

- **问题根因（功能设计遗漏）**：
  - 移动端全局样式自绘了极细滚动条（`::-webkit-scrollbar { width: 4px; }`）；Blink / WebKit 内核只要检测到自定义滚动条样式，便会自动禁用移动端的 Overlay Scrollbar 机制，强制退化为 Classic 占位滚动条（占据真实布局宽度）；
  - 首页在所有项目折叠状态下内容未超一屏，无垂直滚动条，容器 `clientWidth` 为满宽；一旦用户展开项目（如展开 `.omp`），列表高度溢出视口，右侧立即渲染出 4px 自定义滚动条，容器可用宽度瞬间缩水 4px（在不同 DPR 屏幕实测缩水 6px~7px）；
  - 导致 Project 分组标题栏及内部会话卡片的右边缘发生向左骤缩跳动（Layout Shift），折叠回去时又向右弹开，产生强烈视觉顿挫感。
- **槽位常驻锁定与对称留白几何补偿**：
  - **槽位恒定（`scrollbar-gutter: stable`）**：在 `mobile/src/styles/index.css` 中定义 `.scrollbar-stable` 实用类（`scrollbar-gutter: stable`），并在 `HomePage.tsx` 与 `ArchivePage.tsx` 滚动容器上统一挂载（配合 `style={{ scrollbarGutter: 'stable' }}` 双重守卫）；无论内容是否溢出，浏览器均常驻预留 4px 滚动条槽位，彻底消除无/有滚动条切换时的 `clientWidth` 跳变；
  - **左右对称呼吸留白补偿（`pl-4 pr-3`）**：左内边距保持 `pl-4`（16px）；右内边距从原本的 `px-4`（16px）调整为 `pr-3`（12px），加上常驻预留的 4px gutter 槽位，右边缘总留白恒定为 $12\text{px} + 4\text{px} = 16\text{px}$；
  - **贯通对齐与零抖动契约**：卡片左右两侧到屏幕视口边缘的距离无论有无滚动条均恒定为 16px，与顶部 Header 栏（`px-4`）绝对垂直贯通，卡片宽度恒定（`widthDiff = 0`），展开折叠零抽搐。
  - **演进（2026-10-17，契约 96 修订）**：首页 `HomePage` 主列表容器不再走「预留槽位」档，改为 **`.no-scrollbar` + `pl-4 pr-4`** —— 触屏没有 hover，全局桌面口径的 4px 滑块在该容器上常驻显形，用户裁决「能滚动但不要滚动条」；隐藏后 `scrollbar-gutter` 槽位归零（实测占位 0px），右侧 16px 呼吸改由 `pr-4` 独立承担，卡片宽度与改前逐像素一致（358px，零内容位移）。**本节所述 `.scrollbar-stable` 槽位机制仍在 `ArchivePage` 归档列表与 Workflow 卡内滚动区沿用**；`HomePage.tab.test.tsx` 守卫同步改判据（`no-scrollbar` + `pl-4/pr-4` 在场、`scrollbar-stable` 缺席）。详见 [04-98-subtle-scrollbars-parity.md](04-98-subtle-scrollbars-parity.md)。
---

## 3. 关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `mobile/src/pages/HomePage.tsx` | 修改 | 顶部大标题品牌 Logo + 连接中 24px `BrandHero` 拉霸动效；`!sessionsLoaded` 列表区 56px `BrandHero` 占位态；Empty 装饰图标修正为 `BrandMark`；`statusRank` 排序权重解耦 `starting`；主列表容器挂载 `.scrollbar-stable` + `pl-4 pr-3` 消除展开折叠宽度跳动 |
| `mobile/src/pages/ArchivePage.tsx` | 修改 | 归档长列表容器同步挂载 `.scrollbar-stable` + `pl-4 pr-3` 槽位恒定防抖 |
| `mobile/src/styles/index.css` | 修改 | 新增 `.page-push` / `page-push-in` 页面级向左平移推入关键帧动画；新增 `.scrollbar-stable`（`scrollbar-gutter: stable`）实用类 |
| `mobile/src/App.tsx` | 修改 | 路由容器按目标页面动态分流 `.page-push`（进入深层页）与 `.page-in`（返回首页） |
| `mobile/src/pages/SessionPage.tsx` | 修改 | 消息列表首屏落位 `key={`${sessionId}-${tailLoaded}`}` 挂载 `view-enter` 淡入上浮 |
| `mobile/src/components/StatusBadge.tsx` | 修改 | 移除 `idle`/`closed` 绿点分支；同步 `starting` 手机端不绘制指示图标规范注释 |
| `mobile/src/components/SessionCard.tsx` | 修改 | 移除元信息行中冗余引擎文字名；移除 `starting` 静态金点指示（手机端列表视觉降噪）；归档拦截提示精准分流 `archiveStartingToast` |
| `mobile/src/pages/HomePage.tab.test.tsx` | 修改 | 增加滚动容器挂载 `.scrollbar-stable` 与 `pl-4 pr-3` 对称补偿 padding 防回退测试 |
---

## 4. 验证与测试

- **构建与类型检查**：
  - 手机端独立构建：`cd mobile && npm run build`（`tsc --noEmit -p tsconfig.json && vite build`）通过，315 模块打包 0 错误；
  - 根目录类型检查：`npm run typecheck`（node + web 双配置）通过，0 错误。
- **动效与交互验证**：
  - 冷启动或重连时，首页顶部 Logo 播 3.2s 循环拉霸动效，列表区中央显示 56px 拉霸动效与「正在连接桌面…」提示，不再误闪「暂无会话」；
  - 连接就绪后顶部 Logo 平滑淡入切换为静态金色 Logo，列表区无缝切换为真实会话卡片；
  - 首页点击会话卡片进入详情页，整页平滑向左推入（`page-push`），首屏消息淡入上浮（`view-enter`），无硬切跳动；
  - 空闲会话卡片与详情页头部不再出现绿色圆点，视觉干净清爽；会话卡片元信息行仅保留工作区目录与相对时间。

- **长列表展开折叠槽位防抖与对称验证（2026-09-12）**：
  - 运行 `npm run test -- mobile/src/pages/HomePage` 全量 26 项单元测试通过（含 `HomePage.tab.test.tsx` 新增的 `.scrollbar-stable` 样式类与 `pl-4 pr-3` 对称 padding 自动化守卫测试）；
  - 经真实视口（390×844 等）与无滚动条/长内容滚动条模拟对比实测，展开折叠项目前后卡片宽度绝对恒定（`widthDiff = 0`），卡片左右边距均严格等于 16px，彻底消除无/有滚动条切换时的横向抽搐与 Layout Shift；
  - 移动端生产打包 `npm run build:mobile` 顺利通过，全工程 `npm run typecheck` 双配置零错误。
> [← 返回总览](../index.md)
