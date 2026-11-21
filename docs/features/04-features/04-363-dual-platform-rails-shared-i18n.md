# 4.363 双端行条（TopRails）规格单一真源与共享 i18n 基座（`TOP_RAIL_SPECS` · 移动端 `RailHeaderRow` 具名插槽 · `useRailDismiss` 隐藏状态机 · `backgroundRailView` / `worktreeMergeRail` 共享投影 · 英文界面零中文补齐）

> 2026-11-21 落地：用户附桌面/手机截图报「文件变更 rail 双端文案不一致」（桌面「N 个文件变更」、手机「N 个文件改动」，图标也不同），随后追问「反映了双端架构与机制的哪些弊端、如何调整」，并在审阅后裁决**全部落地**（关键步骤自实施、次级任务派 Kimi XAgent、小任务派 DSH XAgent）。判据：**主体属功能设计遗漏** —— 判定逻辑早已共享（`@shared/changesVisibility`、`@shared/topRailsRegistry` 的排序表、`src/shared-ui` 表现原子），但夹在「纯逻辑」与「端侧交互壳」之间的**领域语义层（这个行条叫什么、用哪颗类别图标、文案口径是什么）从未单源**：两端各起 key（`wsChangesCount` ↔ `changesPillCount`）、各选图标（`FileDiff` ↔ `FileCode2`）、各写行条壳；两个 i18n 词典全量平行复制，手机端只能「再写一套词 + 新起一个 key 名」。收口前静态统计（AST，含 `antigravity` domain）：桌面 3,318 键 / 手机 2,020 键、同名交集 1,083（中文逐字相同 907），手机独有键里 208 条中文与桌面某个异名键逐字相同（其中 157 条去掉标点后 ≤4 字，说明「异名同文」不能一刀切判债）。此外英文界面仍有多处中文漏网（主进程通知/对话框/中继错误、SlotBot 气泡、popup、静态 HTML 标题），属「英文版零中文」这条设计只覆盖渲染层、漏了主进程与附属窗口的**设计遗漏**。少数边界问题（新建 worktree `0 ahead + dirty` 被误判已合入、210ms 离场窗口内不复核最新状态导致 Toast 谎报/撤销串会话、待办隐藏键沿用旧回合号、后台行条收帧时钟被首帧重置 effect 清空）属**纯 bug**，随本轮一起修但按避坑模式登记、不硬写成功能点。

- **关联文档**：[04-79-mobile-transitions-and-queue-parity.md](04-79-mobile-transitions-and-queue-parity.md)（TopRails 桌面化与行条顺序）、[04-101-mobile-i18n-and-light-theme.md](04-101-mobile-i18n-and-light-theme.md)（手机端 i18n 体系）、[04-122-git-worktree-isolation-and-safe-merge.md](04-122-git-worktree-isolation-and-safe-merge.md)（合流行条与预检）、[04-45-background-task-hang.md](04-45-background-task-hang.md)（后台任务行条）、[04-28-desktop-pet.md](04-28-desktop-pet.md)（SlotBot 气泡）、[04-53-mobile-pwa-remote-control.md](04-53-mobile-pwa-remote-control.md)（中继链路与跨端投影）、[04-360-architecture-refactor-and-guard-hardening.md](04-360-architecture-refactor-and-guard-hardening.md)（公共件提取与门禁纪律）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目 · **契约 206 / 640**。
- **涉及核心文件**：`src/shared/i18n/*`（新增 7 域 + `index.ts`）、`src/shared/topRailsRegistry.ts`、`src/shared/backgroundRailView.ts`、`src/shared/worktreeMergeRail.ts`、`src/shared-ui/hooks/useWorktreeMergeController.ts`、`src/renderer/src/i18n/domains/*`、`mobile/src/i18n/{zh,en,types,overrides}.ts`、`mobile/src/hooks/useRailDismiss.ts`、`mobile/src/components/{RailRow,SwipeRail,BackgroundRailPill,ChangesStatusPill,CronRail,…}.tsx`、`mobile/src/pages/{SessionPage,HomePage}.tsx`、`src/main/{index.ts,util/atomicFile.ts,engine/session/sessionNotifier.ts,remote/*,pet/*}`、`resources/slotbot/bubble*`、`scripts/{check-reuse,split-i18n,run-gates}.mjs`、`test/{i18nParity,i18nEnglishPurity,conformance/rails.conformance}.test.ts`。

---

## 一、共享 i18n 基座：双端交集下沉，分叉必须显式登记（契约 206）

- **基座**：新增 `src/shared/i18n/`，按域拆成 `changes` / `swarm` / `railsMisc` / `railsOnboarding` / `railsScheduled` / `sharedUi` / `worktreeRail` 七个纯数据文件，由 `index.ts` 汇总为 `sharedI18nZh` / `sharedI18nEn` 与 `SharedI18nKey`。只放**双端交集**词条（桌面 3,318 键全量合单文件既会撞 `arch-budget` 200KB 上限，也会把桌面专有词带进移动端包），`shared` 层保持零 React / DOM / zustand 依赖（R2）。
- **两端展开消费**：桌面 `src/renderer/src/i18n/domains/*.ts` 与手机 `mobile/src/i18n/{zh,en}.ts` 均以 `...sharedI18nZh/En` 为基座展开；`mobile/src/i18n/types.ts` 由「共享键 + 移动专有键 + 覆写」组合而来，不再手工维护全集。**不引入 `t: SharedTranslate` 传参**：`shared-ui` 仍保持 `labels` 注入（R7-P），只把「词从哪里来」单源化，不动翻译接口（避免把全词典 key 类型塞进纯 UI 组件、也避免桌面 `useT` 每次新建闭包与手机稳定引用两套身份差异）。
- **显式覆写**：新增 `mobile/src/i18n/overrides.ts` 的 `MOBILE_COPY_OVERRIDES`，窄屏/触屏/平台差异必须标注 `compact | touch | platform` 与 `note`，且所给 zh/en 必须**确实与基座不同**；普通词典里静默重声明共享键、或留「与基座逐字相同」的冗余覆写，都被 `test/i18nParity.test.ts` 判红。实测登记 22 条（合流条紧凑、影子 git 判拒提示按平台裁剪、塔降级省略操作建议等）。
- **行为口诀**：**「同一个 UI 对象只有一份词；双端差异必须带理由登记，不许在普通词典里静默分叉」**。

## 二、`TOP_RAIL_SPECS`：共有行条的图标与文案口径单一真源（契约 640）

- `src/shared/topRailsRegistry.ts` 从「排序表」扩成「行条规格真源」：`TOP_RAIL_SPECS: Record<TopRailId, TopRailSpec>` 为每条共有行条登记 `desktop.file` / `mobile.file` / `icon`（字符串代号，**按 railId 唯一锁定**），平台确需不同时必须有 `divergenceNote`（现有两处：赛马移动端沿用 `🏇` 字符、仅移动端存在的 WS 断线恢复条用 `status-dot`）。原 `DESKTOP_TOP_RAIL_ORDER` / `MOBILE_TOP_RAIL_ORDER` / `TOP_RAIL_TIERS` / `buildDesktopRailSlots` / `buildMobileRailSlots` 保持不变，行条顺序仍是冻结数组。
- **图标映射走显式静态 Map**（沿用 `fileIconTable` 已验证模式）：严禁 `import * as Icons from 'lucide-react'` + 动态名查询（会把大量导出拖进包），`lucide-react` 侧 `sideEffects: false`，按名静态导入即可 tree-shake。
- 门禁 `test/conformance/rails.conformance.test.ts` 逐 railId 反查源码：`TOP_RAIL_SPECS` 登记的图标必须真实出现在该行条主行的 JSX `icon` 属性里（不是全文 `includes`，同文件展开区或按钮里有旧图标不算数）、`desktop.file` / `mobile.file` 必须存在、未带 `divergenceNote` 的双端图标必须一致、`buildDesktopRailSlots` / `buildMobileRailSlots` 的槽位挂载必须与登记组件**双向 1:1**（互换 merge/cron、同槽多组件、同文件重复挂载都必红），并配必红反例。

## 三、移动端行壳具名插槽 + 统一隐藏状态机

- **`mobile/src/components/RailRow.tsx` 新增 `RailHeaderRow`**：与桌面 `railRow.tsx` 同构的具名插槽壳（`icon` 必填，选填 `title / badge / summary / main / trailing / actions / chevron`），固定 20px 图标槽、34px 行高、`RAIL_PRESS` 按压反馈与展开 `rotate-90`；`main` 与整行 `onClick` 在类型上互斥（防 `<button>` 嵌套）。15 个移动端主行（合流 / 定时 / 队列 / 待办 / 赛马 / 工作流 / 后台 / 塔 / swarm / 影子 git / 超窗 / 变更 / 目标 / 中断恢复 / 实况）一次性迁移，不留半迁移。旧 `RailRow` / `RailIconSlot` / `RailChevron` 作为底层原语保留。
- **`mobile/src/hooks/useRailDismiss.ts`**：把 10 个可隐藏行条各自手抄的「210ms 定时器 + `latestSigRef` 复核 + Promise 结算」收成一个状态机，同步版 `useRailDismiss` 与异步版 `useAsyncRailDismiss` 共用同一核心。不变量：① 离场态只在签名仍等于点击时签名时成立；② 到点**复核最新签名与 `disabled`**，签名已变或 `resolveCommitKey` 返回 `null` 就不落库；③ 覆盖触发、撤销、切会话（`resetKey`）、卸载都取消定时器并把旧 Promise 结算为 `false`（不悬空）；④ 撤销锁在**真正落库后**才更新，切会话后撤旧 Toast 仍回调触发那一刻的 `onUndo`；⑤ `onBeforeDismiss` / `resolveCommitKey` / `onCommit` 抛错都 settle(false) 并留日志。`SwipeRail` 只在 `onDismiss` 解析为 `true` 时弹 Toast —— 不再出现「行条还在、却弹已隐藏」的谎报。
- 待办行条的关闭键改用**点击瞬间的回合号**（`planDismissKey` 基于点击时 plan/messages 求值），210ms 内新回合起跑不会把旧隐藏记录延续到新回合。

## 四、共享展示投影：后台行条与合流行条不再各推一遍

- **`src/shared/backgroundRailView.ts`**：统一 kind 标签 key、宿主 XAgent 取消判定、原生/派生任务归一化、活跃判定与主任务选择、条目签名、`countsOnly` 兜底、Ask-Return 签名合成与可见性投影（`resolveBackgroundRailViewState` 等 10 个导出）。时钟策略仍各自保留：桌面按本机 `now - startedAt` 与源 `elapsedMs` 取大，手机按收帧锚点外推（`createBackgroundRailClock`）且**单调钳制**（迟到帧源值更大也不让耗时回拨）、锚点按当前任务集回收。签名只取活跃项 `key:kind:status`（耗时/进度不进签名），终态保留窗内仍可隐藏、退场不误判为「有新进展」；Ask-Return 用**稳定任务 ID 集合**而非数量，A、B 换成 C、D 但数量不变时也会重新浮现。
- **`src/shared/worktreeMergeRail.ts`**：`deriveWorktreeMergeRail(entries)` 出 `{ mergeInProgress, totalAhead } | null`，`hasDirtyWorktreeEntries(entries)` 出「仍需处理的脏工作区」（已外部合入的检出不算）。桌面 `WorktreeMergeBar` / `WorktreeBranchChip` / `useWorktreeMergeController` 与手机 `SessionPage` 的 `mergeBar`、`pendingMerge` 全部改走共享件；主进程 `runPendingSummary` 同步收口 `alreadyMerged` 判据：**先算 ahead，只有 `ahead > 0` 才用 `merge-base --is-ancestor` 判「已合入」**，新建 worktree（0 ahead）即便分支与基线同 tip 也照常探测未提交文件，「仅看待合流」筛选不再吞掉「0 提交 + 有未提交改动」的条目。
- 合流条文案（`worktreeBarPending` 等）下沉 `src/shared/i18n/worktreeRail.ts`，手机端只保留一条显式 `compact` 覆写（窄屏省略 isolated checkout 背景说明）。

## 五、PWA 会话页生命周期与文案收口

- **定时任务抽屉**：用户表态成功、或候选被外部删除/被其他分支取走，都走同一条 420ms drain（`shown = view ?? cache`），并通过 `onSheetVisibilityChange` 把「抽屉仍可见」上抛给 `SessionPage`，避免 `RailStack` 在离场窗口内提前卸载组件；`CronRail key={sessionId}` 保证切会话不残留旧抽屉。首帧不再被重置 effect 清空 drain 缓存（只在真实切会话时清理）。
- **断线恢复行条**：恢复「整行可继续」交互，右侧 `×` 与左滑同走可撤销暂退（Promise 成功才弹 Toast），不再绕过状态机做永久删除。
- **首页赛马提示**：单场/多场隐藏都接 `useAsyncRailDismiss`；多场在点击瞬间固化目标集，到点只提交「签名仍未变」的目标，撤销遍历**实际提交集**（不是提交那一刻的渲染快照），避免批次内某场被归档后永久隐藏。
- **Workflow 摘要**：去掉调用点与文案双重拼出的 `· · N 阶段` 重复前缀。

## 六、英文界面零中文：把设计覆盖到主进程与附属窗口

- **主进程文案**统一走既有 `L(zh, en)`（`src/main/i18n.ts`）：`sessionNotifier` 自动重试失败正文、`atomicFile` 持久化失败通知、`index.ts` 设置/身份损坏通知、远程中继错误（`relayDnsDiagnostic` 的 fake-ip 与解析失败可行动提示、`relayLeg` 的 4003/4000/4001 原因、`lanRelay` 的退出重试）与 `approvalTracker` / `rpcDeviceHandlers` 的可见提示。
- **SlotBot 气泡窗**：静态 HTML 文案双词典化，`bubble-preload.cjs` 新增 `onLanguage` 桥接 + `PetBubbleWindow` 在设置变化与 `did-finish-load` 时推送语言（`contextIsolation` 下 IPC 不会自动变成 DOM 事件，缺桥接就是死代码）；`PetWindow` 的内存文案（审批/中断/执行中/完成/待命/高负载）与 `pet.html` 一并双语。
- **窗口语言声明**：桌面 `src/renderer/index.html` 标题改中性品牌 `CyberSlots`，`renderer` 与 `mobile` 的 `App` 在语言变化时同步 `documentElement.lang`（与设置语言一致），不再恒定 `zh-CN`。
- **门禁**：`test/i18nEnglishPurity.test.ts` 从「只查词典」扩到源码 AST —— JSX 文本 / 可见属性 / **JSX 表达式子节点与模板字面量** / 否定语言分支（`!isZh ? …`）/ 主进程 `L()` 英文参数与通知/对话框直接字面量 / SlotBot 静态 HTML 与动态词典 / popup 内置词典 / 双端 `lang` 与 HTML 标题，并为每类配必红反例。

## 七、门禁加固（防止本轮收口再次腐化）

- `test/i18nParity.test.ts`：新增「共享基座键集/占位符对齐、两端完整保留共享键、`MOBILE_COPY_OVERRIDES` 合法性（非法理由 / 空覆写 / 冗余同文 / 缺占位符 / 静默覆写必红）」与「同一 UI 对象双端同词」；端内 zh↔en 占位符同步检查。
- `test/conformance/rails.conformance.test.ts`：行条壳真实 JSX（不是只 import）、`RailHeaderRow` 具名插槽、Chevron 不错放图标槽、行高/顶线/按压反馈字面量禁令、`TOP_RAIL_SPECS` 源码落地、槽位 1:1 反查，全部带 `--selftest` 式必红反例。
- 行条类别图标另留**渲染级锚点**（静态反查之外的第二层）：手机 `mobile/src/components/ChangesStatusPill.test.tsx` 与桌面 `src/renderer/src/components/ChangesBar.chips.test.tsx` 各钉一条 DOM 断言 —— `.lucide-file-diff` 存在且 `.lucide-file-code-2` 不存在，防「JSX 登记对、实际渲染换图标」。
- `scripts/check-reuse.mjs`：R1 新增「真源目录内重复定义」判据（先筛根内路径再计数，端外 allowlist 副本不再遮蔽根内重复；按文件去重以放行 TypeScript 合法重载；报错带行号），并为新增共享符号登记 denylist；`--selftest` 增加对应正反例。
- `scripts/split-i18n.mjs`：domain 一旦接入 `@shared/i18n` 展开（`SpreadAssignment`）即 **fail-closed**，拒绝「整目录删除重写」把共享展开键静默吞掉；自检覆盖 spread / 共享 import / 安全目录三类；`--selftest` 挂进 `scripts/run-gates.mjs`。

## 八、验证与待用户实测

- **定向回归**：48 个测试文件 / 572 例全绿（含 `topRailsRegistry` / `backgroundRailView` / `worktreeMergeRail` / `useRailDismiss` / `RailRow` / 15 个行条 / 会话页各交互 / `i18nParity` / `i18nEnglishPurity` / `rails.conformance` / 合流控制器 / 宠物与中继）。
- **静态门禁**：`npm run typecheck` 四段（node / web / mobile / tests）通过；`check-reuse`（含 `--selftest`）、`split-i18n --selftest`、`run-gates --selftest`、`hooks-guard`、`ui-guard`、`arch-budget`、`verify:artifacts` 通过；桌面 `npm run build` 与 `npm run build:mobile` 均成功产出。
- **受控全量**：跑过一次，17 文件 / 29 例失败**全部落在其他并发会话的在途改动面**（引擎认证、快照回放、antigravity/xagent 测试等，均不在本模块改动集内），已在收尾报告点名归属，未回退他人改动；本模块自身的 48 个套件在同一轮全量中全绿。
- **待用户实测**：① 双端打开同一有变更会话 —— 行条文案「N 个文件变更 / N file change(s)」与 `FileDiff` 图标逐字一致；② 左滑隐藏 → 210ms 离场 + Toast，撤销可恢复；让内容真推进后自动重现（含后台任务终态 5 秒窗内隐藏、待办跨回合不误沿用）；③ 新建 worktree 有未提交文件时，合流入口与「仅看待合流」都可见；④ 定时任务抽屉在任务被外部删除后 420ms 平滑离场，不闪没、不留旧会话抽屉；⑤ 切英文界面后，系统通知、远程中继失败提示、SlotBot 气泡与窗口标题均无中文；⑥ `文档 lang` 与界面语言一致。
