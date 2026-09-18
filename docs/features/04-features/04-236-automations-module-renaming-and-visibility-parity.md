# 4.236 自动化任务体系正名「定时任务」→「自动任务 / Automations」（模块能力演进超出初始边界 · 双端全量用户可见文案重构 · 主进程通知同源升级 · 代码标识保持零 churn 稳定 · 契约 184）

> 2026-09-17 落地 · 自动化任务体系模块正名收口：模块能力已由早期单纯的时间定时触发，全面演进为支持**纯手动即时运行（无 schedule 依赖）**、**绝对时刻一次性任务（到期自动归档/删除）**、**跨多会话/多工作区批量并发执行与动态对账**、以及**客户端意外退出/系统关机的中断自愈与常驻恢复**等全生命周期自动化编排。「定时任务（Scheduled Tasks）」已仅能代表该模块能力的冰山一角，且对纯手动批量编排场景存在认知冲突。本轮实施全链路正名：用户可见界面统一正名为**「自动任务 / Automations」**（单体 automation）；主进程系统通知文案同源对齐；代码底层标识（`CronTask`/`CronService`/RPC 协议）保持稳定解耦零 churn；测试用例与断言全量同步更名。

---

## 1. 业务背景与用户诉求

在 CyberSlots 的功能演化过程中，自动化任务模块最初仅用于按照周期性 Cron 表达式在后台静默发起会话提示词（即早期「定时任务」）。但随着系统的快速迭代，该模块承载的业务能力已大幅扩展：

1. **纯手动批量任务（Manual Run Only）**：用户可以创建未配置任何 cron 表达式或未来时刻的任务，仅作为一组预置 Prompt、附件与跨多会话/工作区的「一键执行模板」，通过「立即运行」随需触发；这类任务与「定时」完全无关；
2. **一次性定时任务（Once-only Execution）**：指定精确的绝对时间点触发一次即自动停用或删除，具备倒计时与断电补触发自愈能力；
3. **多目标批量编排与并发控制（Multi-target Orchestration）**：支持绑定任意数量的项目会话，提供串行执行、全局信号量并发控制（`cronParallelConcurrency` 1–20）、换引擎模型/思考深度重写、以及执行中动态增删目标的增量对账；
4. **退出中断恢复卡（Crash Recovery）**：客户端关闭或系统掉电后自动识别 zombie run，启动后补发通知并在总控台与移动端挂载常驻恢复卡，支持「继续剩余未完成项」断点续跑。

在此背景下，用户在使用手动批量任务与中断恢复等功能时产生强烈的认知错位：「我配置的是手动批处理模板，为什么在系统各处都叫『定时任务』？」「英文 Scheduled Tasks 无法涵盖 Manual Triggers」。
经讨论与决策确认，模块名称应**紧跟能力演进**，统一正名为更具包容性与现代感的**「自动任务 / Automations」**。

---

## 2. 根因剖析与决策边界

### 2.1 黄金判据：模块功能演进与认知定位收口
- **非纯代码 Bug，亦非底层数据重构**：底层调度器、持久化结构与并发控制器运行高度稳定，不需要对数据模型和协议做推倒重来式的重构；
- **属于功能认知与产品设计收口**：「定时任务」只是该模块的**一种触发器类型**（Trigger Type），而不是模块本体的抽象定义。正如 iOS「快捷指令」或 Notion「Automations」涵盖定时、事件与手动触发一样，将模块总称升级为「自动任务」，消除了非定时任务挂靠在「定时任务」名下的名不副实感。

### 2.2 架构边界与零 churn 原则
- **用户可见文案全量正名**：
  - 中文界面全面由「定时任务」正名为「自动任务」；
  - 英文界面由「Scheduled tasks / Scheduled task」全面正名为「Automations / Automation」；
  - 移动端底栏 Tab 维持精炼的「Crons」（严格恪守移动端 4 Tab 等分黄金排版规范），首页「更多」菜单项、面板/抽屉标题、总控台卡片、去向行条及系统通知等全部同源升级。
- **触发类型标签保持解耦**：
  - 任务内部具体的触发方式标识（「定时」、「手动」、「一次性」）属于触发类型本身，继续维持各自精准的描述，不与模块总名混淆。
- **代码底层标识严格保持不动（零 churn）**：
  - 内部类名 `CronService`、接口 `CronTask`/`CronRun`、IPC 通道 `cron:*`、RPC 协议 `cron.*`、数据落盘文件名 `cron-tasks.json`/`cron-runs.json` 以及代码注释一律不动；
  - 避免无收益的大面积符号重构引入破坏性迁移或跨端协议断裂。

---

## 3. 核心落地细节

### 3.1 桌面端全量用户可见文案升级（`src/renderer/src/i18n/domains/`）

在桌面端国际化多语言体系中，地毯式升级用户可见文案：

1. **外壳与导航入口（`shell.ts`）**：
   - 侧栏左下方常驻入口：`scheduled: "自动任务"` / `scheduled: "Automations"`。
2. **自动化管理主面板（`scheduled.ts`）**：
   - 面板标题与状态：`cronNewTitle: "新建自动任务"`（`New automation`）、`cronEditTitle: "编辑自动任务"`（`Edit automation`）；
   - 空状态与引导：`cronLoading: "读取自动任务中…"`（`Loading automations…`）、`cronEmpty: "还没有自动任务"`（`No automations yet`）；
   - 归档暂停提示：`cronArchivedPaused: "已归档会话的自动任务已暂停调度，请先还原归档"`（`Automations for an archived chat are paused — restore the chat first`）；
   - 衍生会话去向把关行条：`cronRailTitle: "原对话有 {n} 个自动任务"`（`Source chat has {n} automations`）、`cronRailSheetTitle: "自动任务去向"`（`Automation Destination`）。
3. **总控台（`mission.ts`）**：
   - 看板指引：`mcEmptyAll` 中文案升级为「并行任务、待批准项、赛马与自动任务一目了然」；
   - 窗口提示：`mcCronWindowHint: "仅展示 5 小时内临近执行的任务；已暂停或时间更远的任务见「自动任务」管理面板"`；
   - 中断恢复卡标题：`mcCronInterruptedTitle: "自动任务被中断"`（`Automation interrupted`）。
4. **新会话排队与引导（`onboarding.ts`）**：
   - 等待队列角标：`queueCronBadge: "自动任务"`（`Automation`）；
   - 队列插入提示：`queueCronTitle: "自动任务插入：{name} · 本轮结束后自动发送"`（`Inserted by automation: {name} - auto-sends after this turn`）；
   - 首启功能清单：`onboardingMore` 中的「定时任务」统一对齐为「自动任务」。
5. **偏好设置（`settings.ts`）**：
   - 远程控制说明：`remoteEnableHint` 中「查看会话/审批/通知/自动任务」；
   - 存储迁移保护检查：`dataDirMigrateBusyCrons: "执行中自动任务 {n} 个"`（`{n} running automations`）；
   - 通知分类与日志说明：`notifKindCron: "自动任务"`（`Automation`），`logsHint` 日志范围注明 `automations`。

### 3.2 移动端用户可见文案与抽屉同源升级（`mobile/src/i18n/`）

移动端 PWA 全量同步更新中英文语言包：

1. **导航与管理入口（`mobile/src/i18n/zh.ts` & `en.ts`）**：
   - 首页底栏快捷管理与工具弹出卡片（`HomeMoreMenu.tsx`）：菜单项明确显示为「自动任务」（英文 `Automations`）；
   - 贴底抽屉顶栏标题（`cronTitle`）：升级为「自动任务」（`Automations`）；
   - 新建与删除提示：`createCron: "新建自动任务"`，`cronDeleteConfirm: "确定要删除此自动任务吗？此操作无法撤销。"`（英文 `Are you sure you want to delete this automation? This cannot be undone.`）。
2. **中断恢复与去向把关（`zh.ts` & `en.ts`）**：
   - 崩溃中断卡标题：`cronInterruptedTitle: "自动任务被中断"`（`Automation interrupted`）；
   - 衍生会话 TopRails 把关抽屉：`cronRailTitle: "原对话有 {n} 个自动任务"`，`cronRailSheetTitle: "自动任务去向"`（`Automation Destination`）；
   - 归档联动提示：`cronArchivedPaused: "已归档会话的自动任务已暂停调度，请先还原归档"`。
3. **推送与系统通知设置（`zh.ts` & `en.ts`）**：
   - Web Push 权限与系统通知说明：`pushDesc` 中准确列明「任务完成、错误、自动任务与需要审批/回答的请求会像原生 App 一样弹出系统通知」。

### 3.3 主进程执行通知同源升级（`src/main/cron/CronService.ts`）

主进程中由调度器和执行器发出的各类应用内通知及悬浮气泡文案全面同步升级：
- **执行完成通知**：
  ```ts
  this.notify(L(`自动任务完成：${task.name}`, `Automation done: ${task.name}`), L('点击查看该会话结果。', 'Click to open the result session.'), sessionId, 'cron');
  ```
- **执行失败通知**：
  ```ts
  this.notify(L(`自动任务失败：${task.name}`, `Automation failed: ${task.name}`), err instanceof Error ? err.message : String(err), sessionId, 'cron');
  ```
- **崩溃/退出中断自愈通知**：
  ```ts
  this.notify(L(`自动任务被中断：${task.name}`, `Automation interrupted: ${task.name}`), L(`已完成 ${completedCount}/${totalTargets}，其余标记为中断`, `Completed ${completedCount}/${totalTargets}, remainder marked as interrupted`), undefined, 'cron');
  ```
- **异常阻断与归档校验抛错**：
  - 触发被归档会话任务时抛出错误：`L('已归档会话的自动任务已暂停，请先还原归档', 'Automations for this archived chat are paused — restore the chat first')`；
  - 任务已被用户手动删除时报错：`L('自动任务已不存在', 'Automation no longer exists')`。

### 3.4 自动化测试断言对齐

对直接检查界面文本和通知内容的自动化测试用例进行同步更新：
1. **桌面端 `CronRail.test.tsx`**：断言更新为 `原对话有 2 个自动任务` 与 `自动任务去向`；
2. **移动端 `CronRail.test.tsx`**：断言更新为 `原对话有 2 个自动任务` 与 `自动任务去向`；
3. **移动端 `CronSheet.multi.test.tsx`**：断言更新为 `原对话有 2 个自动任务`；
4. **移动端 `HomeMoreMenu.test.tsx`**：更新首页更多菜单包含「自动任务」选项及对应点击响应测试。

---

## 4. 关键改动文件清单

- `src/renderer/src/i18n/domains/scheduled.ts`：桌面端自动化管理面板、列表、表单及去向行条可见文案正名
- `src/renderer/src/i18n/domains/shell.ts`：桌面端侧栏导航「自动任务」入口文案
- `src/renderer/src/i18n/domains/mission.ts`：总控台看板提示与中断恢复卡文案
- `src/renderer/src/i18n/domains/onboarding.ts`：等待队列来源角标与新用户特性介绍文案
- `src/renderer/src/i18n/domains/settings.ts`：存储迁移保护、远程控制与通知类型文案
- `mobile/src/i18n/zh.ts`：移动端中文语言包全量正名（Tab、抽屉、更多菜单、推送说明）
- `mobile/src/i18n/en.ts`：移动端英文语言包全量正名（Automations / Automation）
- `src/main/cron/CronService.ts`：主进程任务完成、失败、中断及归档拦截通知文案同源升级
- `src/renderer/src/components/CronRail.test.tsx`：桌面端去向行条测试断言对齐
- `mobile/src/components/CronRail.test.tsx`：移动端去向行条测试断言对齐
- `mobile/src/components/CronSheet.multi.test.tsx`：移动端多目标自动化任务测试断言对齐
- `mobile/src/components/HomeMoreMenu.test.tsx`：移动端首页更多菜单测试断言对齐

---

## 5. 研发与设计契约强制固化

在根目录 `AGENTS.md` 中沉淀并固化第 184 条强制契约：

```markdown
184. **自动化任务体系正名与可见文案和底层标识解耦契约（强制）**：自动化任务模块因能力演进（涵盖手动即时运行、一次性绝对时刻、多目标批量并发与崩溃中断自愈等非定时场景），双端用户可见界面与通知文案统一正名为「自动任务 / Automations」（单体 automation，手机端底栏 Tab 保留精炼的 Crons）；底层代码模型、数据表、RPC 协议与文件名（`CronTask`/`CronService`/`cron*` 键名/`cron-tasks.json` 等）严格保持稳定不变，严禁无收益改写内部标识引入全量 churn；类型属性（如定时/手动触发类型）与模块总名严格解耦分流。
```

---

## 6. 验证结果

1. **类型检查与静态守卫**：
   - 桌面端：`npm run typecheck`（Node + Web 双配置 + 483 个文件 hooks-guard 校验）100% 零错误通过；
   - 移动端：`npx tsc --noEmit -p mobile/tsconfig.json` 全绿通过。
2. **自动化测试**：
   - 调度与核心测试：`npx vitest run src/main/cron src/renderer/src/components/CronRail` 全量 5 套件 41 项测试 100% 通过；
   - 移动端测试套件：`npx vitest run mobile/src` 全量 117 套件 517 项单测 100% PASS。
3. **代码与工作区洁净度核查**：
   - 严格遵循纯文档只读原则，未触动任何无关业务逻辑；所有代码改动与文案正名仅作用于 i18n 展示层与通知文本，底层协议与数据结构 100% 零破坏。
