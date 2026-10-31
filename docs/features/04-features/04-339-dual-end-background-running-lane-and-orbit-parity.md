# 4.339 双端「后台运行中」统一归入进行中（看板分桶 · 侧栏筛选 · 萌宠态势 · 手机端排序与星轨环）

## 背景与用户诉求

用户在看板上指出一张后台运行中的会话卡被放在「最近完成」列里，并追问「后台运行中的，应该放到『执行中』类别吗」；随后进一步追问手机端的表现（「手机端呢，排序有执行中优先，后台执行 loading 图标在左侧有些区别」），并在两个候选方案中拍板选 **方案 1**：手机端后台态收归左侧引擎圆片的星轨公转轨道（与前台在跑共用同一个动效位），不在标题行另挂 spinner。

## 根因与定性

**属功能设计遗漏收口（跨端状态语义未闭环），不是实现层 bug。**

- **主进程早就把后台挂起当作「未消停」**：`SessionManager` 在 `turn.ended` 带 `backgroundPending` 时刻意**不盖 `completedAt`、不发完成通知**，登入 `deferredCompletion` 延后，等 `alive + pending === 0` 才结案（见 §4.45）。
- **看板分桶却只看 `completedAt`**：`boardSessionLane` 只认 `session.status` / `interrupted` / `dispatching` / `completedAt`，于是①有历史完成记录的会话（旧轮次时间戳仍在）掉进「最近完成」，卡面同时渲染「后台运行中」徽章与 done 列专有的成果摘要/diff，自相矛盾；②首轮即派发后台任务的新会话（`completedAt == null`）在后台子代理运行期间**从看板彻底消失**。
- **各面各写一份计数门槛**：桌面看板分桶、侧栏行图标、侧栏状态筛选、桌面萌宠、手机端卡片、手机端排序各自拼 `status + 计数`，任何一处漏读 `bgPending` 就会割裂（此前侧栏行图标已把后台态画成品牌三星，看板却当它已完成）。
- **手机端图标位错位**：手机端 `StatusBadge` 原本只承载异常/待介入态（黄问号 / 红点 / 琥珀点），加后台态时照搬了桌面窄行的 13px `BrandSpinner` 塞进标题文字正前方，把标题往右顶了一截，破坏列表标题列左对齐；而手机端自有的左侧引擎圆片体系（40px 圆片 + `AgentOrbitRing` 星轨）本就是前台在跑的专属表达位。

## 判据单一真源（`src/shared/boardSessions.ts`）

新增 `isBackgroundRunning(status, bg, dispatching)` 与 `BackgroundCounts`，并给 `boardSessionLane` 增加第三参 `backgroundRunning`：

- **只有 `idle` / `closed` 才有后台语义**：`running` / `awaiting` 由会话自身状态表达，`starting` 只是引擎生命周期（冷启动不是任务在跑），`error` 优先显示错误；投递在途（`dispatching`）那一拍主进程正在起回合，不算后台挂起。
- **计数判据**：`bg.alive + bg.pending > 0`（存活后台任务 + 已完成待接续）。
- **调用点可叠加自有优先级**（手机端赛马 `raceAwaiting` 等），但**不得另写计数门槛**。
- `boardSessionLane` 的优先级：`awaiting/error` → `inbox`；`interrupted` → `interrupted`（保留用户唯一能点到「继续执行」的泳道，卡面徽章仍按 bg 显示「后台运行中」，两处语义不冲突）；`running / dispatching / backgroundRunning` → `running`；其余按 `completedAt` → `done`。

## 落地细节

### 桌面端

- **总控台分桶（`src/renderer/src/components/mission/MissionControl.tsx`）** —— `partitionBoardSessions` 新增 `bgRunning` 第四参；后台在跑的会话进左区「活跃工作台」的 `data-mc-running-grid`，不再掉进右区「最近完成」，也不渲染 done 列成果摘要。
- **「全部停止」只认真实回合（同文件）** —— 派生 `cancellable`（`status === 'running'` 或发送/主进程投递在途）作为停止按钮的计数与作用对象。后台挂起的会话主回合已收尾，对它调 `cancelSession` 停不掉引擎侧后台工作，反而留下 `userStopPending` / `cancelRequested` 挂账、误杀随后的自动接续回合。
- **看板卡面徽章（`src/renderer/src/components/mission/SessionCard.tsx`）** —— 内联门槛换成 `isBackgroundRunning(meta.status, bg, dispatching)`，与看板分桶同源。
- **侧栏状态筛选（`src/renderer/src/components/sidebar/sidebarModel.ts` 的 `applyFilter`）** —— 新增 `bgRunning` 末参：「运行中」筛选**包含**后台在跑的会话，「已完成」筛选**排除**它（互斥，同一会话不得同时出现在两个筛选里）。
- **侧栏折叠组头星轨（`src/renderer/src/components/sidebar/SidebarGroups.tsx` 的 `useGroupRunning`）** —— 组内存在后台在跑的会话时，折叠态天体星轨同样点亮，与行图标同口径。
- **快捷键导航序列（`src/renderer/src/shortcuts.ts` 的 `orderedSessionIds`）** —— 与侧栏展示集同源：按 `ui[sid].bgPending` 投影 bg 集合后传入 `applyFilter`。
- **桌面萌宠（`src/main/pet/PetWindow.ts`）** —— `getActiveTasks()` 与 `syncStatus()` 把 `remoteBackgroundCounts(sessionId)` 经 `isBackgroundRunning` 传入 `boardSessionLane`，后台在跑的会话按「运行中」进伴随气泡任务列表，不再被当成已完成。

### 移动端

- **卡片动效位收归左侧引擎圆片（`mobile/src/components/SessionCard.tsx`）** —— `bgRunning` 与前台 `busy` 共用同一个左侧圆片动效位（`ring-accent/35` + `AgentOrbitRing` 星轨公转）；标题行不再挂任何 spinner，标题列恢复左对齐。与前台的区分交给「正在做什么」行是否流光（只有真实回合 `conversationBusy` 才流光，后台挂起时该行保持静态弱墨）。
- **徽章组件瘦身（`mobile/src/components/StatusBadge.tsx`）** —— 删除 `bg` / `label` 两个入参与品牌三星分支，该组件回到「只承载异常/待介入态」的单一职责。
- **「进行中优先」排序（`mobile/src/components/sessionTree.tsx` 的 `sortSessions`）** —— 新增 `bgRunning` 末参：空闲梯队（`idle/closed/starting`）里后台在跑的会话与前台在跑同取 `SESSION_STATUS_RANK.running` 梯队，按家族时间混排；`awaiting` / `error` 仍按自身状态优先（不越权），与赛马信号的越权规则同构。
- **首页接线（`mobile/src/pages/HomePage.tsx`）** —— 排序传入 bg 集合；位置组组头（`mobile/src/components/PositionGroupHeader.tsx`）折叠态星轨按 bg 点亮；「运行中的对话豁免展示条数上限」的活跃判定（`isSessionActive`）同样纳入 bg 会话。
- **后台态门槛唯一真源** —— 手机端 `bgRunning` = `!busy && !engineStarting && !raceAwaiting && isBackgroundRunning(session.status, digest?.bg, dispatching)`，赛马待决策优先于后台态（与桌面卡面顺序一致）。

### 双端订阅性能（`useBackgroundRunningIds`）

桌面端（`src/renderer/src/hooks/useBackgroundRunningIds.ts`）按 `ui[sid].bgPending`、移动端（`mobile/src/hooks/useBackgroundRunningIds.ts`）按 `digests[sid].bg` 投影会话 id 集，**订阅走签名串**：`ui` / `digests` 随流式消息每帧换引用，直接订阅会把看板、侧栏组头、首页整树重渲染；签名只在计数集合变化时才变，zustand 的 `Object.is` 比较因此真正生效。

## 刻意的取舍

- **未把后台挂起纳入归档拦截** —— 归档并不等于停引擎，而长驻观察型后台任务（Monitor 类）会让归档入口永久不可用；该闸口维持原口径（仅 `running` / `starting` / `awaiting` / 赛马在跑拦截）。
- **后台挂起不提供回合停止钮** —— 主回合已收尾，无可中止的回合；停止能力留在顶栏「全部停止」之外，避免误杀自动接续回合。

## 验证

- **定向单测 8 文件全绿**（vitest 展开后 32 个测试文件 **380 例**）：`collapseChains.test.ts`（后台进 running / 被打断优先 / `isBackgroundRunning` 全状态矩阵）、`MissionControl.layout.test.tsx`（后台会话留在活跃工作台且不进最近完成 / 全部停止只中止真实回合）、`Sidebar.grouping.test.tsx`（运行中筛选含 bg、已完成筛选排除 bg）、`shortcuts.test.ts`、`sessionTree.test.ts`（bg 与 running 同梯队 / 不越权 awaiting·error）、`SessionCard.bgBadge.test.tsx`（星轨环取代标题 spinner）、`HomePage.raceSort.test.tsx`、`PetLiveAndBubble.test.ts`。
- **类型检查**：`typecheck:node` / `typecheck:web`（tsc 段）/ `typecheck:mobile` / `typecheck:tests` 均零错误；`typecheck:web` 的门禁链在 `check-reuse` 阶段因**他人未提交的 `mobile/src/rpc/protocol.ts` 改动**红（非本改动）。
- **门禁**：`lint-guard`（无新增违规）、`ui-guard`、`airspace-guard`、`arch-budget-guard`、`agents-md check`、`notes-guard`、`test-policy-guard`、`check-deps` 全通过。
- **改动面**：`scope:check` 本次 17 个文件全在声明面内；清单外的 9 项越界为他人在途改动，未触碰。
- **附带**：`mobile/src/pages/ArchivePage.searchSwipe.test.tsx` 的空态文案断言解耦（改断言「陈旧命中已消失」，不再钉死空态文案），避免文案调整即假红。
- 按契约 417 **未跑全量**。

## 待用户实测

1. 桌面总控台：找一个回合已收尾但后台任务仍在跑的会话 → 应出现在左区「活跃工作台」运行中网格、徽章显示「后台运行中」，右区「最近完成」不再出现它；顶栏「全部停止」计数不含它。
2. 桌面侧栏：状态筛选「运行中」能看到它、「已完成」看不到；折叠所在分组时组头星轨亮。
3. 手机首页：排序选「进行中优先」→ 它排在等待操作 / 已完成之前；左侧引擎圆片亮星轨环，标题前无 spinner；折叠分组时组头星轨亮。

## 相关

- §4.18 总控制台（双区工作台与三类在途任务行级物理分流）
- §4.45 引擎后台任务挂起交互（`bgPending` 计数与完成语义 deferral 的源头）
- §4.1 会话与侧栏（状态筛选与折叠组头星轨）
- §4.28 桌面萌宠（任务态势与看板同源）
- §4.81 手机端首页品牌化与状态徽章对齐（手机端徽章与引擎圆片表达）
- §4.22 品牌 loading 动效体系（品牌三星 / 星轨动效）

> [← 返回总览](../index.md)
