# 4.296 多目标批量自动任务编排与运行台账（双端同构 · 串行 Lazy Fork 与并发窗口信号量 · 目标集实时对账 · 退出中断常驻恢复卡 · 运行详情取消剩余三阶段状态机 · 契约 30/32/98/184/286/312）

## 1. 用户诉求与设计根因

用户在实际使用 CyberSlots 时提出高频批量诉求：「我有时候要跑一些自动化任务，比如给对话批量加 doc，并且要把对话切换到 omp 引擎（因为 omp 里的 gemini 模型有套餐额度），现在用 computer use 去模拟执行很慢很卡，能通过协议直接驱动吗？怎么设计一套协议驱动能力？」。
在后续交互细化过程中，用户进一步围绕多目标自动任务的实际使用场景连续提出核心交互与架构要求：
1. 「详细设计这个和定时任务的区别是什么？比如定时任务支持同时挂给多个对话，不就实现诉求了吗？」；
2. 「任务留着啥意思？轮到该对话执行任务了再 fork（lazy fork）」；
3. 「是否保留不是有个选项吗？跑完后去向保留或删除」；
4. 「选项卡都改成新建对话页同款的滑动胶囊（SlideTabs）」；
5. 「侧栏现在支持多选了吗？怎么触发操作」；
6. 「新建定时任务弹窗里怎么模型文字和 placeholder 一个颜色？分不清填没填」；
7. 「选择对话时支持点击 project/workspace 后全选，支持按创建时间/更新时间筛选，桌面和移动端同构」；
8. 「执行中编辑，添加了新的对话进去会怎样？手机端 10/50 总数为什么没更新」；
9. 「正在运行的定时任务还能立即运行和删除吗？是否应该禁止」；
10. 「查看正在进行的任务，应该是点击『50对话』还是点击『30/50』？退出程序中断了再打开怎样交互？总控台能有通知点击后继续吗」；
11. 「不需要限制数量吧？如果串行不需要限制数量，如果并行选择时不能超出，并且要考虑串行超量切并行的情况」；
12. 「并行一般电脑也撑不住 50 个并发吧？可以设置并发量吗？如果设置了并发量，那其实并行也无需限制总数吧？并发量不要在通用设置，就在定时任务这里设置，并且记住上次的选项值」；
13. 「鼠标悬浮在删除按钮上，当『再点击一次停止任务并删除』Tip 消失后出现的『删除』Tip 位置不对了」；
14. 「定时任务如果正在执行，电脑和移动端面板加一个 loading 效果」；
15. 「定时任务的模块名称是否要升级呢？自动任务？你的想法是」；
16. 「自动任务配置了切换引擎和模型，为什么对话只满足了切换引擎，没有把模型改成配置的模型（如 omp 停留在 glm-5.3 而非 gemini-3.8-flash）」。

### 根因分析：单目标定时机制与复杂多会话批处理诉求的鸿沟

1. **Computer Use UI 模拟的低效与抢占硬伤**：
   - 使用 Computer Use（桌面截图 + OCR/树感知 + 鼠标点击键盘输入）驱动批量对话不仅执行极其缓慢（单会话往往需要 1~3 分钟）、CPU 与截屏资源消耗高，而且会强制抢占焦点，导致用户无法在电脑上进行任何其他工作；
   - 本系统原本在主进程就内置了完整的全功能异步 IPC 与远程 JSON-RPC 通道（`SessionManager.prompt`、`forkToEngine` 等），且支持 `origin: 'auto'` 自动发送与排队，完全具备毫秒级协议直发能力。
2. **定时任务（CronService）架构与批量自动化需求 80% 同构，仅缺多目标编排**：
   - 评估表明另起一套独立的 `automation` 批处理子系统属于严重重复造轮子，定时任务现有机制（`announceUser` + `prompt(origin:'auto')` 派发、会话忙碌入队自动出队、通知中心推送、归档联动、删会话级联）天然契合；
   - 核心缺陷在于历史模型仅支持 `sessionId?: string` 单目标绑定，缺乏多目标扇出编排、细粒度运行台账（run ledger）、串行状态机与切引擎自动迁移。
3. **并发安全、进程资源与模型漂移防护缺失**：
   - 并行若直接使用全量 `Promise.all` 会瞬间拉起数十个独立的引擎 CLI 子进程（如 50 个 omp/codex 进程同时常驻），引发严重内存暴涨与供应商 TPM/RPM 速率熔断；
   - OMP 等基于会话持久化存储的引擎在 `session/resume` 时会恢复引擎端存储的模型，spawn `--model` 参数被忽略，导致自动化切引擎在同引擎会话上只换了引擎、未切换目标模型。

---

## 2. 核心架构与设计决策

### ① 数据模型泛化与纯手动任务合法化（`src/shared/types.ts`、`src/main/cron/CronService.ts`）

`CronTask` 扩展多目标与高级编排字段（完全兼容旧版单绑定）：
- `sessionIds?: string[]`：多目标绑定会话 ID 数组；主进程 `boundSessionIds(task)` 纯函数执行 `sessionId` 与 `sessionIds` 合并去重，写入时规范化布局（`sessionId` 承载首项以保持旧版兼容）；
- `serial?: boolean`：执行方式（`true` = 串行依次跑；`undefined`/`false` = 并行同时跑）；
- `switchEngine?: EngineId`：统一切换目标引擎；
- `stopOnError?: boolean`：串行模式失败策略（`true` = 出错即停；`undefined`/`false` = 跳过继续）；
- **纯手动任务合法化**：`CronService.upsert` 移除「必须至少包含一个有效 cron 表达式」的强校验；当 `task.onceAt == null && crons.length === 0` 时认定为合法的「纯手动任务」，调度器 `tick()` 循环主动跳过、永不自动触发，仅供用户手动点击「立即运行」或外部 RPC `cron.trigger` 消费；
- `onceAfter`（`'disable' | 'delete'`）由一次性任务扩展至纯手动任务共用，执行完成后统一执行停用或自动删除。

### ② 串行 Lazy Fork 与并行全局信号量并发窗口（`CronService.ts`）

1. **串行 Lazy Fork 与自动原子迁移（契约 30）**：
   - 串行执行（`runItemsSerial`）采用 `for..of` 循环逐个推进；
   - 轮到当前目标会话且即将派发的前一刻，才检查目标引擎并按需调用 `sessions.forkToEngine`（**Lazy Fork**），彻底杜绝任务在中途取消时产生大量空分叉垃圾会话；
   - 针对非原地分叉产生的新会话 ID（`created.id !== item.sessionId`），自动将任务绑定数组中的旧 ID 原地替换为新 ID 并立即 `persist()` 落盘，**完全不触发 CronRail 人工表态弹窗**，实现全自动平滑跟随。
2. **并行全局并发窗口信号量（契约 98）**：
   - 彻底废除「绑定目标最多 50 个」的人为死限制，串行与并行均支持绑定任意数量对话；
   - 并行派发（`runItemsParallel`）引入基于 `settings.cronParallelConcurrency`（1–20 可调，默认 5）的**全局信号量机制**（`acquireParallelSlot`），所有并行 run、跨任务共享这组并发槽位；
   - 槽位覆盖从 fork 到回合结束（`await prompt` / `awaitQueuedTurn`）的全生命周期，未获得槽位的目标在队列中维持 `pending` 状态，既不伪造「派发中」假进度，又从根本上死守普通电脑内存与 API 并发防线。

### ③ 运行台账体系与执行中目标集动态对账（`CronService.ts`、契约 32）

1. **轻量运行台账持久化（`userData/cron-runs.json`）**：
   - 引入 `CronRun` 与 `CronRunItem` 数据结构，每次触发生成独立 run 记录，按时间倒序封顶维护 50 条；
   - 每个 item 记录 `sessionId`、`originSessionId`（fork 前源会话）、`status`（`pending | dispatching | running | done | error | skipped | canceled`）、`startedAt`、`endedAt` 与 `error` 摘要；
   - `persistRuns()` 单点落盘并向全端广播（桌面 IPC `cronRunsChanged` 与移动端 RPC `cron.runsUpdated`）。
2. **执行中编辑目标集动态对账（`reconcileRunningRunTargets`，契约 32）**：
   - 任务在执行中被用户编辑保存时，主进程自动对账目标变化：
     - **新增目标**：实时作为 `pending` 项追加并入当前正在运行的 run（串行在后续循环轮到即跑，并行进入下一轮 drain 循环被并发 worker 捞起），运行总数（如 10/50 → 10/60）双端同帧响应刷新；
     - **移除目标**：若该项尚处于 `pending` 状态，即刻改判为 `canceled` 并标注「已从任务移除」；若该项已经在途（running / dispatching），由于已发指令不可撤回，放行其自然跑完；
     - **快照隔离**：Prompt 任务书、目标引擎与执行策略严格维持起跑时的快照不变，当前 run 绝不受影响，编辑改动仅在下次触发时生效。
3. **温和取消机制（`cancelRun`）**：
   - 用户取消正在运行的 run 时，仅将未派发的 `pending` 项批量翻转为 `canceled`，绝不暴力中断正在模型侧执行的回合或清空会话已排队的消息，保障数据安全。

### ④ 启动退出中断自愈与常驻恢复卡（契约 32）

1. **退出中断自愈（`loadRuns`）**：
   - 应用重启加载 `cron-runs.json` 时，扫描发现仍处于 `status === 'running'` 的僵尸 run（在途回合随进程退出已不可挽回），将其所有未完成 item 批量自愈为 `error`（原因标明「应用退出中断」），并在 run 级别权威盖章 `interrupted: true`。
2. **双端常驻中断恢复卡（`InterruptedCronCard`）**：
   - 启动阶段在通知中心补发一条 error 级告警通知（「自动任务被中断：已完成 N/M，其余标记为中断」）；
   - 桌面总控台（`MissionControl.tsx`）与移动端抽屉（`CronSheet.tsx`）顶部常驻挂载 `InterruptedCronCard`，展示任务名、已完成进度 `done/total`；
   - 提供「继续剩余 N 项」按钮：内部严格调用 `runNow(id, onlySessionIds)` 针对未完成会话发起全新的独立 run 续跑，并自动消费并淘汰旧的中断卡；支持本次运行期临时暂缓退出。

### ⑤ 双端选择器体验升级（`SessionPickerModal` / `SessionPickerSheet`）

1. **项目与聊天血统分组**：
   - 会话列表依据 `chatMode === 'work'` 与源目录基名自动聚合为项目组与纯聊天组，与侧栏及首页心智绝对统一；
2. **组头三态全选**：
   - 组头内嵌三态复选框（全选 ✓ / 部分 − / 空 □ + `已选/可见` 计数），点击全选严格作用于当前搜索与时间筛选后的可见有效子集，已绑定的锁定项（preselected）予以豁免保护；
3. **时间多维筛选行**：
   - 搜索框下方新增筛选工具条：支持「创建时间 ｜ 更新时间」字段切换，搭配「全部 ｜ 今天 ｜ 近 3 天 ｜ 近 7 天 ｜ 近 30 天」五档范围快速胶囊，排序与单行相对时间文本动态跟随所选时间字段；
4. **移动端 `createdAt` 投影补齐**：
   - 在 `settingsProjection.ts` 与 `protocol.ts` 补齐 `SessionSummary.createdAt` 可选字段，移动端通过 `m.createdAt ?? m.updatedAt` 优雅兜底。

### ⑥ UI 交互细节加固与滑动胶囊应用

1. **通用滑动高亮胶囊组件（`SlideTabs.tsx`）**：
   - 抽取纯 CSS DOM 测量的高性能滑动分段胶囊组件，自动任务表单中的引擎选择器（支持图标/Tip/横向滚动）、触发计划（重复/一次性/手动）及 CronBuilder 频率预设全面替换为滑动胶囊；
2. **执行中操作安全与防重**：
   - 正在执行的任务其「立即运行」按钮双端置灰禁用并悬浮提示「任务正在执行中」，主进程保留 running 闸口兜底；
   - 桌面删除按钮升级为 `ConfirmTrashButton` 3 秒武装自动复位的二段确认（执行中提示「停止剩余并删除」），移动端弹窗在执行中强化风险说明；
   - 列表任务卡运行进度「N/M」文本支持直接点击唤出 `RunDetailModal` / `RunDetailSheet`，查阅各会话耗时、展开失败原因并支持「重试失败项」；
   - 桌面与移动端列表标题在任一任务执行时显示 13px `BrandSpinner` 三星脉冲动效。
3. **Tip 动态内容重定位（契约 125）**：
   - 解决二段确认由长文案「再点击一次停止任务并删除」自动复位为短文案「删除」时浮层坐标错位悬空缺陷，`Tip.tsx` 在 `content` 变化时于 `useLayoutEffect`（绘制前）按新尺寸同步重算锚定。

### ⑦ 引擎 Resume 期望模型对齐（`OmpAdapter.ts`、契约 286）

1. **OMP Resume 模型漂移根治**：
   - OMP 引擎在 `session/resume` 时会恢复引擎端持久化在会话中的模型配置，spawn 传入的 `--model` 参数无法覆盖；
   - 当任务通过 `switchEngine` 切换到 OMP 并指定了目标模型时，若目标会话此前已是 OMP 会话，其适配器在挂起唤醒阶段执行 `applyConfigOptions` 会被引擎实报旧模型覆盖 `currentModelId`，导致执行时实际运行旧模型；
   - 在 `OmpAdapter.ts` 的 `start()` 阶段，在 `applyConfigOptions` 执行前暂存期望模型（`opts.modelId`）；启动后若期望模型有效且与引擎实报不符，主动调用 `reconcileModelAfterStart` 向引擎下发 `setModel` 对齐并广播最新 `models.update`，彻底根除模型倒退。
2. **全引擎排查与 Kimi KAP 留痕加固**：
   - 经对开源引擎源码（D:/ai-agent/ 下 codex, claude-code, opencode, kimi-code）深度审计证实：Codex 每次 resume 明确下发并应用覆盖模型；Claude Code 本地会话不持久化 per-session 模型；OpenCode 模型逐消息 body 下发无漂移可能；
   - Kimi KAP 虽具备对齐逻辑，但此前启动 `setModel` 异常被静默吞噬，补充 `compatAudit` 与警告日志留痕。

### ⑧ 模块正名「自动任务 / Automations」（契约 184）

双端用户可见界面与通知文案由原先狭隘的「定时任务」全量统一升级为「自动任务 / Automations」（单体 automation，手机底栏 Tab 保持精简 Crons），底层协议、存储数据与代码标识（`CronService`、`cron*`）保持稳定不变，零无益 churn。

### ⑨ 运行详情「取消剩余」三阶段演进式状态机（契约 312）

1. **业务背景与交互裂隙**：
   - 自动任务主进程采用**温和取消（Gentle Cancel）**心智 —— 仅取消尚未派发的排队目标（置 `canceled`），对已经派发到引擎并在途执行的会话不强杀（保护上下文完整与落盘一致性）；
   - 之前双端运行详情（`RunDetailSheet.tsx` / `RunDetailModal.tsx`）右侧仅以 `{run.status === 'running' && <button>取消剩余</button>}` 作为门禁；在多目标并发跑场景下，用户点击「取消剩余」成功后，未派发项全部变更为「已取消」，但由于在途项仍在运行，`run.status` 依然为 `'running'`；此时「取消剩余」按钮仍然赫然在目且保持可点击状态，用户再次点击毫无反应，产生严重认知困惑（“是不是坏了？到底生效没？”）。
2. **演进式三阶段状态机架构（方案 C）**：
   - **阶段 1：可操作态（`run.status === 'running' && pendingCount > 0`）**：展示可点击线框胶囊 `[ 取消剩余 ]`（点击在途呈现 11px `BrandSpinner` 并禁用防重）；
   - **阶段 2：已生效只读态（`run.status === 'running' && pendingCount === 0 && canceledCount > 0`）**：原地无缝切换为不可点击中性弱墨徽标 `已取消剩余`（保持同宽同高无边框底衬，严禁仍显示可点按钮误导用户，亦严禁突兀消失造成视口坍塌；向用户如实提供取消成功的正反馈并解释下方条目的已取消状态）；
   - **边界保护（`run.status === 'running' && pendingCount === 0 && canceledCount === 0`）**：初始全并发且无排队项（例如单目标启动即运行中）直接不渲染任何取消控件，杜绝误导用户可强杀在途会话；
   - **阶段 3：终态（`run.status !== 'running'`）**：所有在途项收尾后取消相关控件全部隐退不占位（如有失败项由底部通栏按钮 `[ 重试失败项 (N) ]` 接管）。
3. **双端同构与多语言四处对齐**：
   - 移动端 `RunDetailSheet.tsx` 与桌面端 `RunDetailModal.tsx` 同源实现；新增 `cronRunCanceledRest` 词条（中文「已取消剩余」/ 英文「Rest canceled」），严格补齐桌面 `scheduled.ts` 与移动端 `zh.ts`/`en.ts`/`types.ts` 四处（契约 206）。
---

## 3. 关键文件与改动清单

| 模块 | 文件 | 改动说明 |
|---|---|---|
| **共享协议** | `src/shared/types.ts` | `CronTask` 扩展 `sessionIds/serial/switchEngine/stopOnError`；新增 `CronRun`/`CronRunItem` 数据模型；新增 `settings.cronParallelConcurrency` |
| **共享协议** | `src/shared/ipc.ts` | 新增 `cronRunsList/cronCancelRun/cronRunsChanged` 频道与方法定义 |
| **共享协议** | `src/shared/remote.ts` | `RemoteCronTask` 投影新字段；`SessionSummary` 补齐 `createdAt` |
| **主进程** | `src/main/cron/CronService.ts` | 多目标编排、串行 Lazy Fork、并行信号量并发窗口、动态目标对账、运行台账持久化、启动自愈通知 |
| **主进程** | `src/main/cron/CronService.multi.test.ts` | 新增 20+ 项多目标、并发窗口、对账、中断自愈与换绑集成测试 |
| **主进程** | `src/main/remote/rpcHandler.ts` | 新增 `cron.runs/cron.cancelRun` RPC；`cron.trigger` 扩展失败项重试；白名单支持新字段 |
| **主进程** | `src/main/engine/omp/OmpAdapter.ts` | 启动期 `reconcileModelAfterStart` 自动对齐期望模型，根除 resume 模型漂移 |
| **主进程** | `src/main/engine/kimi/KimiKapAdapter.ts` | 启动期 `setModel` 异常补齐 `compatAudit` 留痕 |
| **桌面端** | `src/renderer/src/components/SlideTabs.tsx` | 新增高性能 DOM 测量滑动高亮分段胶囊组件 |
| **桌面端** | `src/renderer/src/components/ScheduledView.tsx` | 「执行目标」分段、目标列表、并行/串行/失败策略选择、就地并发数配置、运行进度与对账弹窗挂接 |
| **桌面端** | `src/renderer/src/components/cron/SessionPickerModal.tsx` | 会话选择器：项目与聊天分组、组头三态全选、创建/更新时间多维筛选 |
| **桌面端** | `src/renderer/src/components/cron/RunDetailModal.tsx` | 新增运行详情对账弹窗：状态列表、失败展开、跳会话、温和取消与重试失败项 |
| **桌面端** | `src/renderer/src/components/mission/MissionControl.tsx` | 总控台条带区新增常驻 `InterruptedCronCard` 中断恢复卡 |
| **桌面端** | `src/renderer/src/components/ConfirmTrashButton.tsx` | 抽取通用 3 秒二段确认删除按钮组件 |
| **桌面端** | `src/renderer/src/components/Tip.tsx` | `useLayoutEffect` 监听 `content` 动态变化并在绘制前重算锚定坐标 |
| **移动端** | `mobile/src/components/CronSheet.tsx` | 同构实现多目标表单、并发数配置、运行进度卡、中断恢复卡与运行详情联动 |
| **移动端** | `mobile/src/components/cron/SessionPickerSheet.tsx` | 85vh 高抽屉会话选择器：血统分组、组头三态全选、时间筛选与滚动防穿透 |
| **移动端** | `mobile/src/components/cron/RunDetailSheet.tsx` | 85vh 运行详情抽屉：多状态映射、温和取消与失败项一键重试 |
| **移动端** | `mobile/src/components/cron/RunDetailSheet.cancel.test.tsx` | 新增运行详情「取消剩余」三阶段状态机与边界用例（4 项测试全绿） |
| **桌面端** | `src/renderer/src/components/cron/RunDetailModal.cancel.test.tsx` | 新增桌面端运行详情「取消剩余」三阶段状态机与边界用例（4 项测试全绿） |
| **移动端** | `mobile/src/components/cron/InterruptedCronCard.tsx` | 抽屉列表顶部常驻中断恢复卡 |
| **多语言** | `src/renderer/src/i18n/` & `mobile/src/i18n/` | 模块正名「自动任务 / Automations」，补齐多目标、选择器、对账中英词条 |

---

## 4. 研发规范与强制契约沉淀（关联 AGENTS.md）

- **契约 30（定时任务切换引擎增配模型与思考深度契约）**：统一切换引擎时动态展开目标引擎的模型与思考深度，切引擎原子重置，主进程透传参数随 fork 生效；
- **契约 32（定时任务中断恢复卡与执行中目标集动态对账契约）**：程序退出中断自愈后双端常驻呈现恢复卡（一键续跑未完成项），执行中编辑仅动态对账目标集且 Prompt 维持起跑快照隔离，执行中禁止重复立即运行并升级删除确认；
- **契约 98（定时任务绑定目标不设限与并行全局并发窗口信号量受控契约）**：串并行均不设绑定目标数量上限，底层并行派发通过全局信号量（`settings.cronParallelConcurrency`，1–20 默认 5）控制在途并发峰值，并发设置在表单内就地配置并持久化记忆；
- **契约 125（悬浮提示动态内容重定位与全等防抖契约）**：Tip 组件在内容动态变化时在 `useLayoutEffect` 按最新尺寸重算锚定坐标，坐标未变保留旧引用防循环；
- **契约 184（自动化任务体系正名与可见文案和底层标识解耦契约）**：全端用户可见界面与通知文案统一正名为「自动任务 / Automations」，底层数据与协议标识保持稳定不变；
- **契约 286（OMP 引擎 resume 期望模型对齐契约）**：OMP 适配器在 `start()` 阶段通过 `reconcileModelAfterStart` 主动将引擎会话与期望模型对齐，防止 resume 读取持久化旧模型产生隐性漂移。
- **契约 312（自动任务运行详情「取消剩余」三阶段演进式状态机契约）**：针对温和取消心智，运行详情右侧操作控件实现可操作态（`pending > 0`）→ 已生效只读态（`pending === 0 && canceled > 0`）→ 终态隐退的三阶段状态机，无剩余项时不暴露可点按钮，初始无排队不展示，彻底消除误导与布局跳变。

---

## 5. 验证结果

- **类型检查与工程门禁**：
  - 桌面端：`npm run typecheck`（Node + Web 双配置 + hooks-guard 483 文件）全绿通过，0 错误；
  - 移动端：`cd mobile && npx tsc --noEmit -p tsconfig.json` 0 错误；
- **单元测试与集成测试**：
  - 自动任务主进程测试：`src/main/cron/` 4 个测试文件 / 35 项测试（覆盖串行 Lazy Fork、并行信号量控速、目标集动态追加与移除、快照隔离、中断自愈与级联删除）100% 绿灯；
  - 远程服务与 RPC 测试：`src/main/remote/` 17 个测试文件 / 94 项测试全绿；
  - 桌面端组件与 Tip 测试：Tip 动态重定位与多目标组件测试 100% 绿灯；
  - 移动端组件测试：`mobile/src/` 117 个测试文件 / 517 项测试（含 `CronSheet.multi`、`SessionPickerSheet`、`InterruptedCronCard`）全量通过；
- **引擎适配测试**：
  - 全引擎套件（OMP / Codex / Claude / OpenCode / Kimi）：48 个测试文件 / 979 项测试全量通过，OMP 模型对齐回归断言全部满足。
