# 4.18 总控制台（Mission Control）
- **进行中泳道稳定排序（2026-08-13，滚动阅读防打扰设计收口）**：「进行中」列此前每次渲染都按 `updatedAt` 降序重排——每回合开始（`session.status: running`）才 bump `updatedAt`（§4.1 bumpSessionChain），并行会话/赛马角色/cron 并发时列内卡片对应反复换位，用户向下滚动阅读时视口内容被顶走、感觉「滚动位置被重置」（scrollTop 其实不归零，是卡片顺序变化把正在读的位置挤走）。现改稳定排序 `stableRunningOrder(prev, next)`（纯函数、导出供单测）：**新成员置顶**（首次进入本列、或离开后重新进入的会话，内部按 updatedAt 降序）、**已在列内的成员保持上一次相对顺序不动**（parallel 回合开跑不再把老成员洗牌）、首帧 prev 为空按 updatedAt 降序铺陈；组件用 `runningOrderRef`（useRef）跨渲染记住上次快照。只有真正新开跑的会话才顶到最上（新任务不被淹没在列底），老成员之间不因 updatedAt 抖动换位；新卡插入顶部仅把内容**下推**、不归零滚动位置（卡片稳定 key，DOM 复用）。待办/被打断/已完成列仍按 updatedAt 降序不变。新增 `MissionControl.runningOrder.test.ts` 4 例（重 bump 不换位 / 新成员置顶 / 首帧降序 / 离开重进回顶）。若后续用户选择「新成员插底部」只需调整该纯函数，滚动阅读完全不受顶部插卡影响。
- **「全部停止」确认弹窗（2026-08-12，破坏性批量操作设计遗漏收口）**：「进行中」列头全部停止钮点击不再直接批量中止，改弹确认弹窗（红 OctagonX 标题 `mcStopAllConfirmTitle` + 说明 `mcStopAllConfirmBody`「将中止所有正在运行的任务，此操作不可撤销。」+ 取消 / 红色「全部停止」确认钮）；确认后才对 `columns.running` 逐个 `cancelSession`；点遮罩/Esc（`useEscClose`）取消关闭；确认钮执行期原有 `stopAllBusy` 进行中态逻辑不变
- **卡片状态徽章（发送在途 / 启动中语义，2026-08-12）**：徽章文案此前只看 `meta.status`（`idle/closed` 兜底显「已完成」），而「进行中」泳道还受渲染层乐观 `sending[id]` 驱动——发送后到引擎回 `starting/running` 前（IPC 往返、冷启动并发软限排队、agy 预检、斜杠路由、变更快照等），卡片在「进行中」泳道却显「已完成」。现 `SessionCard` 增 `dispatching = sending && (status==='idle'||status==='closed')`：徽章显「正在启动」（i18n `startingEngine`，starting 样式 accent 脉冲点）；`live` 纳入 dispatching（活动行 / 停止钮可用）；`busyUi` 纳入 dispatching → 状态图标用品牌三星动效 BrandSpinner（awaiting 保持 CircleHelp 黄问号）；引擎回 `starting/running` 切「执行中」，发送失败 `sending` 复位回真实状态。
- **入口与路由**：侧栏顶部新建会话钮右侧 LayoutDashboard 图标钮（带待处理数红色角标）；`chatStore.dashboardOpen` 驱动，无活动会话/赛马时占据主内容区（路由优先级 RaceView > ChatView > MissionControl > NewSessionView）
- **打开对话侧栏同步定位（2026-08-13）**：卡片点击 / 键盘流 Enter / cron 条「跳转上次会话」三处打开对话的入口在 `selectSession` 后一并 `requestSidebarReveal(id)`——侧栏退出搜索面板、展开目标所在顶层分组与嵌套分支祖先、「显示更多」分页放大并平滑滚动到该行（复用通知定位的同一机制，见 §4.27；赛马卡 openRace 不切会话不触发）。`selectSession` 本体不内嵌 reveal，新导航入口需显式调用
- **三列看板**：进行中（running/starting/sending）/ 等你处理（awaiting/error）/ 最近完成（按最后活动时间倒序 cap 30，前 12 张懒水合消息详情）；列头带计数徽章（等你处理列计数并入被打断数）；各列独立空态文案；全空时 EmptyHero 落地页（新建会话 / 发起赛马两个 CTA）
- **chained 分支链折叠（2026-08-12，设计遗漏收口）**：切引擎分支（`chained`）在数据上是独立新会话、但视觉上“接管”父会话（同一条对话只显示链上最新叶子）——`visible` 先经 `collapseChainedAncestors` 沿 `parentId` 链折叠所有 chained 分支的祖先，看板每条对话只显示链上最新叶子；否则父子同标题平铺两张卡，且子分支活动经 `bumpSessionChain`（§4.1）冒泡父 `updatedAt`，早已完成的父卡会被顶到「已完成」列顶部并显示「刚刚」。普通 fork（`␂` 前缀、`chained` 未设）不算接管，父卡保留。
- **被打断分区块（2026-08-12）**：带 `interrupted` 标记的会话从 inbox 拆出独立区块，插在决策赛马卡之后、inbox 主体之前（琥珀小标题 + 计数徽标 `bg-warn/15 text-warn`，与 inbox 主体 `border-t` 分隔）——inbox 只留等待权限/出错，被打断的单独收纳；键盘流（j/k/Enter）也把 interrupted 卡排在决策赛马之后、inbox 之前；列头 count/highlight 一起并入
- **过滤与搜索**：workspace/Projects/Chats 过滤 chips（带计数）+ 标题关键字搜索框（`/` 快捷键聚焦）
- **卡面直批**（SessionCard，全部操作不必切入会话）：
  - permission 待审批：卡面直接列选项钮（复用 permission.request 的 requestId+options），一键批准/拒绝；`a` 快捷键 = 选中卡按默认 allow 项批准（defaultAllowOption）
  - ask_user 提问：选项按钮直接上卡面作答
  - steer 追加指令：卡内展开输入行，运行中会话注入当前回合（codex 原生 steer）或排队到回合后；队列非空时卡面显示队列徽章
  - 错误会话：一键重试（重发最后一条 user 消息，BrandSpinner 进行态）
  - 运行中：单卡停止钮 + 「进行中」列头全部停止钮
  - Goal 会话：卡面显目标文本 + 预算进度条 + 暂停/续跑钮
- **被打断卡片**（2026-08-12，普通会话重启打断）：状态行琥珀点 + `text-warn`「被打断」；不套完成列摘要，而显示一行「进行到哪一步」（优先实时活动 `activity`，重启后为空时从水合历史 `lastStep` 兜底取尾部最近一次有内容的工具调用/回答/提问）；卡片点击仍走 `selectSession` 进会话（不发新 IPC）；**底部「继续处理」整宽按钮**（i18n `mcInterruptedResume` / 提示文 `mcInterruptedResumePrompt`）：点击直接 `sendPromptTo` 向该会话发送「继续处理中断的任务，从上次中断处接着完成。」——人留在总控台不进会话，主进程 `prompt()` 顶部清 `interrupted` 标记并回推 `session.meta` patch，卡片自动从分区块移入「进行中」列；发送期间按钮显示品牌 spinner 禁连点，失败静默留原区可重试
- **信息密度**：Plan 进度环（SVG 圆环 N/M）· 完成卡成果摘要（最终回复首段 + 文件变更数统计 + 未读金点、悬停浮现「标记已读」）· 上下文水位条（>65% 黄 >85% 红，同 Composer 圆环阈值）· 费用/token 角标（有真实 usage 的引擎）· 引擎图标 + 相对时间
- **赛马泳道条**（有进行中赛马才浮现）：每场一卡，RACE_STAGE_ORDER 七段分段进度条（repairing 视觉归 auditing 段）+ 被打断徽章；**judging 且未采纳 = 「等你决策」**进待办列高亮卡（一键进入赛场）；宿主对话已归档的赛马一并收纳——不进泳道/待办列（`raceHostArchived` 共享谓词，src/shared/race.ts），还原宿主后自动回来，数据不删、进宿主对话仍可从 🏇 入口查看；无宿主的赛马不受影响；**赛马错误目前只落在赛马视图错误横幅，泳道未显示错误徽标（设计缺口，见 §八 backlog）**
- **cron 任务条**：启用任务行内展示下次运行倒计时（零依赖 `cronNext.ts` 前推匹配器）+ 立即运行 / 暂停恢复 / 跳转上次会话，不必进定时任务管理模态
- **键盘流**：j/k 在全部卡片间移动选中（accent 描边 + 自动滚入视口）、Enter 打开会话/赛场、a 批准选中卡首个待审批、`/` 聚焦搜索；输入汇聚焦时不抢键
- **任务栏角标**（App 级 useTaskbarBadge，不依赖总控台打开）：待处理数 = 非归档非赛马的 awaiting/error 会话 + judging 未采纳赛马（宿主已归档的赛马不计，与泳道/待办口径一致）；renderer canvas 画 32×32 红圈（#e5484d）白字（>99 显 99）经 `badgeSet` IPC → `win.setOverlayIcon`，归零即清；侧栏入口角标同源同步
- **数据安全**：纯增量渲染（只读 sessions/races/goals/queue/lastActivity + 懒水合消息），不触碰消息持久化路径；全部 zustand 选择器遵守稳定引用约开（EMPTY_XXX 常量兑底，见 §五坑表）
- **泳道头部与卡片引擎位逐像素对齐（2026-08-12 QA 实测补齐）**：泳道标题行图标左缘对齐卡内引擎图标列 —— `BoardColumn` 头部 `pl-[14px]`（= 子区 `px-0.5` 2px + 卡片 `p-3` 12px，泳道图标从 content 边缘 8px 移到 14px 与 EngineIcon 同位）；泳道标题文字左缘对齐卡内标题 —— 头部 `gap-2`（14 + icon13 + 8 = 35px = 卡片 `px-0.5`2 + `p-3`12 + EngineIcon13 + `gap-2`8 = 35px），泳道类别文字（进行中/等你处理/最近完成）与卡内标题同列
- **头部横向对齐（2026-08-12，顶部横向对齐带）**：总控台头部（标题 + 键盘提示 + 搜索框）容器统一 `h-12`（原 `px-6 pb-3 pt-5` 自撑，中线 y≈75）——与左侧「新对话」按钮、会话头部、右侧 dock tab 栏同一条水平对齐带，标题/键盘提示/搜索框中线同落 y=64；下方「全部」过滤胶囊行 `pt-[5px]` 使胶囊中线（y=107）与左侧 SESSIONS 行（文字+搜索/筛选钮行）同线，见 §4.1 顶部横向对齐带
- 实现：`src/renderer/src/components/mission/`（MissionControl.tsx 看板主体 / SessionCard.tsx 卡面直批 / cronNext.ts cron 前推）+ chatStore `dashboardOpen/openDashboard` + App.tsx `useTaskbarBadge`；i18n `mc*` 词条（zh+en）

> [← 返回总览](../index.md)
