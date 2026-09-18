# 4.234 移动端触觉反馈（Haptics）地毯式对齐收口与全交互链路覆盖（2026-09-17）

## 1. 背景与用户反馈

用户在移动端 PWA（`mobile/src/pages/SessionPage.tsx`）操作输入框上方行条（TopRails）时敏锐发现并提出关键体验疑问：
* **现象**：点击「待办 2/3」展开待办清单时手机有明显轻触震动反馈；但点击上方同款样式的「等待发送 1」展开排队队列时，手机却完全没有震动。
* **诉求**：用户明确提出「检查震动的逻辑，展开待办就有振动，展开等待发送就没有震动呢」，并在查明首个差异后进一步提出「地毯式排查」要求。

经排查，该现象不仅局限于输入框上方的行条，全移动端各个组件在历史渐进迭代中，不同时期由不同功能引入的触觉反馈（Haptics）存在大量**同类交互实现标准不一、单侧实现遗漏与跨页面体验断层**的问题。该问题属于典型的**移动端微交互触觉反馈设计遗漏与全链路体验收口**。

---

## 2. 根因深度排查

移动端底层已自研完备的触觉反馈引擎单例 `HapticsManager`（`mobile/src/services/haptics.ts`），规范明确定义了三级基础冲击、三种结果通知与高频防积压节流：
* `impact('light')`（15ms）：用于通用点击、手风琴折叠展开、菜单弹出、悬浮控制；
* `impact('medium')`（28ms）：用于关键操作与确认（如归档、撤销回退、保存）；
* `impact('heavy')`（45ms）：用于危险/破坏性操作（如删除、强制清空、滑动越界撞击）；
* `selection()`（tick 8ms + 40ms 防积压节流）：用于刻度盘切换、Tab 分段选择、单选勾选、列表项拖拽换位；
* `notification('success' | 'warning' | 'error')`：用于异步结果反馈。

然而在各业务组件消费时，由于缺乏强制契约约束，呈现出以下四大断层：

### 2.1 断层一：输入框上方行条卡（TopRails）实现割裂
* `PlanWidget.tsx`（待办）、`CronRail.tsx`（定时任务去向）、`SessionPage.tsx`（Worktree 合流）、`LiveScreenPill.tsx`（画面观测）在 `onClick` 中规范调用了 `haptics.impact('light')`；
* 同属 TopRails 体系的 `SessionPage.tsx` 等待发送队列（`QueuePanel`）、`ChangesStatusPill.tsx`（文件变更）与 `RaceStatusPill.tsx`（赛马成员态势）仅在 `onClick` 执行布尔状态切换或裸调回调，**完全漏掉了 `haptics.impact('light')`**。

### 2.2 断层二：正文消息流手风琴折叠展开全面静音
* 顶部走表指示行 `LiveTicker.tsx` 在点击折叠展开思考时显式调用了 `haptics.impact('light')`；
* 正文中的核心折叠块：`MessageBubble.tsx` 的待办卡片（`TodoCard`）、`TurnParts.tsx` 的独立思考块（`ThinkingBlock`）、活动窗内思考行（`ThinkRow`）、已完成工具摘要行（`ToolSummary`）、单工具明细行（`ToolLine`）、文件编辑卡（`EditCard`）、已结束回合总折叠行（`WorkedForRow`）以及 `MdCodeBlock.tsx` 代码块展开/收起按钮，**全部未接入触觉引擎**。

### 2.3 断层三：列表分组与会话树折叠跨页面不一致
* `ArchivePage.tsx`（归档页）的 `toggleGroup` 与 `toggleCollapseAll` 明确调用了 `haptics.impact('light')`，交互质感极佳；
* `HomePage.tsx`（首页）的项目分组折叠（`toggleGroup`）、置顶分组折叠以及会话树子分支折叠（`toggleBranch` / `SessionCard.tsx` 的 `onToggleChildren` 胶囊）**均未调用震动**；
* `SessionCard.tsx` 贯穿深滑归档触发了 `medium` 震动，但用户通过滑动露出后直接点击「归档」按钮时却没有任何震动。

### 2.4 断层四：抽屉、悬浮控件与菜单选项遗漏
* `HomeMoreMenu.tsx`（首页菜单）、`SearchSheet.tsx`（全局搜索）、`SessionToolbar.tsx`（模型与思考深度能量舱）触觉覆盖严谨；
* `WorkspaceFilesSheet.tsx`（工作区抽屉）在切换「文件」与「变更」Tab 时未调用 `selection()`，点击文件夹展开/折叠目录时未调用 `light`；
* `BackToBottom.tsx` 悬浮按钮点击回到底部时未调用 `light`；
* `SessionPage.tsx` 底栏各快捷触发器（引擎选择、会话选项 ＋、长文放大、Plan/Goal 状态 Tip）以及展开后弹出的标题菜单（`titleMenu` 15 项）与加号菜单（`moreMenu` 7 项）内部按钮点击均缺少触感。

---

## 3. 核心改造与全链路收口

地毯式排查后，统一按《触觉反馈分级标准》对四大模块、16 处交互实施全量对齐收口：

### 3.1 输入框上方行条（TopRails）全量补齐
1. **等待发送队列（`mobile/src/pages/SessionPage.tsx`）**：
   * 队列 Header 展开/收起按钮补齐 `haptics.impact('light')` 并注入 `aria-expanded` 属性；
   * 队列项引导按钮（`steerQueuedItem`）、编辑按钮（`editQueuedItem`）、删除按钮（`deleteQueuedItem`）操作补齐 `haptics.impact('light')`；
   * 拖拽手柄触碰（`onGripTouchStart`）与跨行移动命中（`onQueueTouchMove`）接入 `haptics.selection()`，实现平滑刻度质感。
2. **文件变更行条（`mobile/src/components/ChangesStatusPill.tsx`）**：
   * 导入 `haptics`，点击触发 `onOpen()` 前补齐 `haptics.impact('light')`。
3. **赛马成员态势行条（`mobile/src/components/RaceStatusPill.tsx`）**：
   * 导入 `haptics`，点击展开成员网格（`handleRowClick`）、打开赛场（`handleOpenRace`）与返回宿主（`handleBackToHost`）全量补齐 `haptics.impact('light')`。

### 3.2 消息流手风琴折叠展开统一贯穿
1. **正文待办卡片（`mobile/src/components/MessageBubble.tsx`）**：
   * `TodoCard` 折叠/展开按钮补齐 `haptics.impact('light')`，与 TopRails 待办行条保持 100% 同构体验。
2. **回合过程与工具卡（`mobile/src/components/TurnParts.tsx`）**：
   * 导入 `haptics` 单例；
   * `ThinkingBlock`：独立思考块展开/收起注入 `haptics.impact('light')`；
   * `ThinkRow`：活动窗内单行思考展开/收起注入 `haptics.impact('light')`；
   * `ToolSummary`：完成态工具摘要展开明细瀑布流注入 `haptics.impact('light')`；
   * `ToolLine`：单工具明细行展开输出正文注入 `haptics.impact('light')`；
   * `EditCard`：代码修改卡片展开 diff/patch 注入 `haptics.impact('light')`；
   * `WorkedForRow`：回合过程总折叠行展开注入 `haptics.impact('light')`；
   * `TurnStats`：复制结论与复制回答成功触发 `notification('success')`，点击回答信息卡触发 `impact('light')`。
3. **代码块展开（`mobile/src/components/MdCodeBlock.tsx`）**：
   * 底部「展开剩余 N 行」按钮与右上角折叠箭头同步注入 `haptics.impact('light')`。

### 3.3 列表分组、分支与卡片手势对齐
1. **首页列表折叠（`mobile/src/pages/HomePage.tsx`）**：
   * 项目分组折叠 `toggleGroup` 补齐 `haptics.impact('light')`，消除与归档页 `ArchivePage` 的体验落差；
   * 会话树子分支折叠 `toggleBranch` 补齐 `haptics.impact('light')`。
2. **会话卡片与手势（`mobile/src/components/SessionCard.tsx`）**：
   * 会话卡子分支折叠胶囊点击与键盘回车（`onToggleChildren`）补齐 `haptics.impact('light')`；
   * 手势滑动露出归档按钮后，用户主动点按「归档」按钮触发 `haptics.impact('medium')`，与贯穿深滑归档的触感级别保持对齐。

### 3.4 抽屉、悬浮控件与菜单选项全量覆盖
1. **工作区抽屉（`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`）**：
   * 导入 `haptics`；
   * 切换「文件」与「变更」Tab 触发 `haptics.selection()`；
   * 点击目录树文件夹展开/收起（`toggleDir`）触发 `haptics.impact('light')`；
   * 点击文件树刷新按钮触发 `haptics.impact('light')`。
2. **「回到底部」悬浮钮（`mobile/src/components/BackToBottom.tsx`）**：
   * 组件内部封装 `haptics.impact('light')`，使主会话流与赛马执行过程抽屉（`RaceLaneSheet`）等全场景通用受益。
3. **会话页底栏入口与弹出菜单（`mobile/src/pages/SessionPage.tsx`）**：
   * 输入框草稿图片删除小叉号补齐 `haptics.impact('light')`；
   * 底栏引擎切换、会话选项（＋）、长文输入放大、Plan 模式提示、Goal 模式提示按钮补齐 `haptics.impact('light')`；
   * 会话选项（＋）菜单：相册选图、展开输入、发起赛马、进入赛马、复盘赛马、Plan 模式开关、Goal 模式开关全量注入 `haptics.impact('light')`；
   * Plan Tip 与 Goal Tip 退出模式按钮注入 `haptics.impact('light')`；
   * 标题更多操作菜单（`titleMenu`）：重命名、工作区、文件、终端、画面观测、置顶/取消置顶、锁定/解锁、分支对话、Fork 会话、归档对话、新建/查看定时任务、导出、用量统计等 15 个菜单项全量补齐 `haptics.impact('light')`。

---

## 4. 研发与设计契约强制固化（`AGENTS.md` 契约 176）

在根目录 `AGENTS.md` 沉淀第 176 条强制契约「移动端触觉反馈（Haptics）分级标准与可交互元素全链路闭环契约（强制）」：
* 移动端所有手风琴折叠展开（TopRails 各行条、正文思考块、工具摘要、代码编辑卡、待办卡、代码块、分组与分支折叠）必须显式挂载 `haptics.impact('light')`；
* 选项卡/Tab/分段切换（`Segmented`、工作区 Tab 等）必须统一使用 `haptics.selection()`（8ms tick）；
* 操作菜单弹出与菜单项点击（标题菜单、＋ 菜单、更多操作）必须统一触发 `haptics.impact('light')`；
* 核心关键操作（归档、撤销回退）统一采用 `haptics.impact('medium')`；
* 严禁同类交互单侧实现遗漏造成跨组件与跨页面触觉割裂。

---

## 5. 验证结果

1. **自动化单元测试验证**：
   * `mobile/src/pages/SessionPage.queueAnim.test.tsx` 新增等待发送队列展开/收起触觉反馈专项测试（Spy 断言 `haptics.impact('light')` 被精准调用，测试通过）；
   * 执行 `SessionPage.queueAnim.test.tsx`、`PlanWidget.test.tsx`、`ChangesStatusPill.test.tsx`、`RaceStatusPill.render.test.tsx`、`RacePage.test.tsx`、`HomePage.tab.test.tsx`、`SessionCard.chatMode.test.tsx` 7 个测试套件，**39 项用例全部 100% 绿灯通过**。
2. **全项目静态与架构守卫验证**：
   * 运行 `npm run typecheck`（Node + Web 双配置 + 162 个 hooks-guard AST 静态守卫 + check-reuse 架构纯净性校验），**0 错误 0 警告**。
3. **移动端生产打包验证**：
   * 执行 `npm run build --prefix mobile`，图标生成、独立 tsconfig 类型校验及 Vite 生产打包顺利完成，无任何未捕获异常。

---

> [← 返回功能列表总指引](../index.md)
