# 4.349 文件变更 rail 隐藏后自动重现（编辑活动维度 + settle 补拉 + 双端单一真源收敛）

> 2026-11-28 追加入账：§五「变更提交态分层（uncommitted / staged / partial / committed / ignored）与已提交保护闸」—— 同一模块文档现同时覆盖「改了什么」与「相对真实 Git HEAD 提交了什么」两个维度。

> 对应源码：
- 共享层：`src/shared/changesVisibility.ts`、`src/shared/changesVisibility.test.ts`、`src/shared/i18n/changes.ts`
- 主进程：`src/main/worktree/sessionGitState.ts`（提交态唯一探测）、`src/main/worktree/sessionGitState.test.ts`、`src/main/worktree/gitRunner.ts`、`src/main/engine/changeTracker.ts`、`src/main/engine/session/sessionLifecycleOpsCoordinator.ts`
- 桌面端：`src/renderer/src/components/workspace/useChangedFiles.ts`（新）、`src/renderer/src/components/useChangesRailState.ts`（新）、`src/renderer/src/components/workspace/WorkspacePanel.tsx`、`src/renderer/src/components/workspace/DiffView.tsx`、`src/renderer/src/components/ChangesBar.tsx`、`src/renderer/src/components/railRow.tsx`、`src/renderer/src/components/Composer.tsx`、`src/renderer/src/components/RightDock.tsx`、`src/renderer/src/components/MessageItem.tsx`
- 移动端：`mobile/src/pages/SessionPage.tsx`、`mobile/src/pages/session/SessionOverlays.tsx`、`mobile/src/components/ChangesStatusPill.tsx`、`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`、`mobile/src/components/workspace/ChangeDiffView.tsx`

---

### 一、用户诉求与设计根因分析

用户实机反馈：**手机端在「输入框上方文件变更行条」上左滑隐藏后，后续同一会话里 AI 又编辑了几个文件，行条却不再自动出现**（截图：变更行条已消失，同回合后续 `Edit` 工具卡持续产生）。用户随后追加架构诉求：「这问题涉及到 8 个文件？架构上有问题吧？把架构优化掉，高内聚低耦合，能复用的能力都提取出来」。

**判据：功能设计遗漏（双端一致性收口），非纯代码 bug。**

契约 49 早已规定「常驻状态提示一律遵循同一『左滑隐藏 → 状态真变化自动重现』Snooze 契约：关闭记忆按提示签名落 localStorage（签名必须含能区分『同一条通知』与『有新进展』的字段）」，但变更 rail 的落地缺了两处设计：

1. **取数缺 settle 补拉**：桌面端 `useChangedFiles` 与手机端变更抽屉 `WorkspaceFilesSheet` 都有「立即 + 900ms + 1800ms」三拍对账（工具活动的 `session.invalidate` 通知可能早于主进程 ChangeTracker 落账，shell 改动更要等回合末 git 扫尾）；唯独手机端 `SessionPage` 这条 rail 路径**只拉一拍**。首拍抢到旧清单后，同一 running 回合不再有第二次取数触发点 → 新清单永不进入视图，rail 永远不再出现。
2. **关闭签名缺「有新进展」维度**：变更签名只由 `path:adds:dels:tracked` 组成，而台账统计是**回合冻结口径** —— 同一长回合里再改几个文件、净增删不变时签名逐字节相同，旧关闭记忆吞掉新进展（用户截图中 `b.ts` 连续 ±1 正是该形态）。契约 49 要求的「能区分『同一条通知』与『有新进展』的字段」在变更 rail 上从未落地。

3. **架构层重复**（用户点名）：可见性判定与关闭键散落在桌面 `Composer`（算一遍活动串）、桌面 `ChangesBar`（再算一遍、写法不同）、手机 `SessionPage`（算第三遍）、手机 `ChangesStatusPill`（第四遍）；桌面取数 hook 埋在 6000 行的 `WorkspacePanel` 里；`ChangesBar` 作为叶子组件还自起了一份取数实例，导致「所见清单」与「所落关闭键」可能来自两个快照。

---

### 二、落地细节

#### 1. 共享规则层补齐「编辑活动」维度（`src/shared/changesVisibility.ts`）

- **`changesEditActivity(messages)`**：取最近一张编辑卡的「回合:调用身份:状态」串（`17:call-1:completed`）。同一调用 `in_progress → completed`、或新调用到达都是新进展；普通文本与 bash 不遮蔽、不冒充编辑证据；`failed/canceled` 不算进展（失败的编辑不唤醒已隐藏行条），回退到更早的编辑卡保持证据连续。编辑工具判定 `isEditTool` 导出复用（`toolKind` / `toolName` / 标题动词 / 结构化 diff 四路），`@shared` 与桌面取数 hook 共用同一份正则，端内不得再抄。
- **`changesDismissKey(entries, activity)`**：关闭键 = `清单签名@编辑活动`；活动不可得时退化为裸清单签名。
- **`resolveVisibleChanges(entries, dismissed, activity)`**：命中关闭键 → 隐藏；清单真更新或活动前进 → 重现。**活动证据暂不可得时按「签名段」兜底**（水合首帧 / 尾窗无编辑卡）：`sig@历史活动` 与旧格式裸 `sig` 都命中 → 已隐藏行条**不闪烁复活**（失败关闭：证据缺失时不拿空窗口当新进展）；清单真变化时签名段不同，仍自然重现。
- **`CHANGES_SETTLE_DELAYS_MS`**：settle 补拉节奏常量下沉共享层（`[900, 1800]`），桌面 `useChangedFiles` / 手机 `SessionPage` / 手机变更抽屉三处消费同一真源，登记进 `check-reuse` R1 名单禁止端内再抄。
- **回看上限 400 条**：编辑活动只回看最近 400 条消息 —— 编辑证据不会离「现在」太远，纯文本/bash 长会话不再每拍 O(全窗) 尾扫（契约 315 每拍成本）；超限落进签名段兜底，语义等价。

#### 2. 桌面端单一真源收敛（取数 hook 平移 + rail 状态 hook）

- **`useChangedFiles.ts`（新文件）**：变更清单取数 hook 从 `WorkspacePanel.tsx` 整体平移（模块级 `changesCache` + `useChangedFiles` + 编辑工具谓词），`WorkspacePanel` 随之瘦身后 **−104 行**；`RightDock` / `MessageItem` 的 import 切到新路径，公开面保留一行 re-export 兜底。
- **`useChangesRailState.ts`（新文件）**：桌面 rail 状态 hook（`visible` + `dismissKey`），与 mergeBar / cronRail / tower / ctxOverflow 等其余 rail 的 state hook 同构 —— `Composer` 的 changes 槽位与 `ChangesBar` 共用同一实例口径。
- **`ChangesBar` 回归纯渲染**：删除自起的 `useChangesRailState` 调用，`dismissKey` 由 `Composer` 下传 —— 叶子组件不再持有数据源，「所见清单」与「所落关闭键」恒同源同快照（消除三份取数实例与「点隐藏不生效」窗口）。
- **手机端对称收敛**：`SessionPage` 只保留三拍取数与槽位注册，编辑活动派生与隐藏判据下沉进 `ChangesStatusPill`（与 `PlanWidget` 分工同构：组件内部消费共享规则，页面只传 `messages`）；页面侧可见性判定加 `useMemo`，流式每拍不再重复尾扫全窗。

#### 3. 手机端三拍补拉与离场时序加固（`mobile/src/pages/SessionPage.tsx` / `ChangesStatusPill.tsx`）

- **三拍对账**：`session.changesList` 立即读取后于 900ms / 1800ms 各补拉一拍（与桌面、抽屉同口径），同一轮只接受最新发出的响应（请求序号守卫），慢旧响应不得回盖新清单；失败静默保留上一份成功清单。
- **离场时序**：`ChangesStatusPill` 的 210ms 落库窗口内若出现新进展则**不落旧关闭键**；「点击时所见的签名」改由 `useEffect` 提交（渲染期写 ref 在并发渲染下可能落进被丢弃的帧）；离场定时器随卸载清理（切会话/行条转隐藏的窗口内不得对旧会话落库）。
- **隐藏动画语义**：同一回合新编辑到达 → 离场态自动失效 → 行条带新内容原地弹出（`rail-row-in`）。

#### 4. 守卫与复用收口

- `scripts/check-reuse.mjs` R1 名单新增 `changesEditActivity` / `changesDismissKey` / `isEditTool` / `CHANGES_SETTLE_DELAYS_MS` —— 端内再抄任一符号即红。
- 桌面端删除 `isEditish` / `isFileCapableTool` 的本地副本，统一消费 `@shared` 的 `isEditTool`。

---

### 三、验证结果

- **定向 12 个测试文件 / 98 例全绿**（`src/shared/changesVisibility.test.ts` 26、`mobile/src/components/ChangesStatusPill.test.tsx` 13、`mobile/src/pages/SessionPage.changes.test.tsx` 1、`src/renderer/src/components/ChangesBar.chips.test.tsx` 7、`Composer.topRailsOrder` / `RailAlignment` / `EditCard.align` / `Composer.hiddenModels` / `ContextOverflowRail` / `SessionPage.planWidget` / `WorkspaceFilesSheet`（含 resolve）共 51）；按契约 417 **未跑全量**。
- **可失败性自检**：改动前「同回合等值编辑重现」用例实测为红（新签名维度缺失）；「运行中重现」用例实测为红（无 settle 补拉）。
- **双端类型检查 0 错误**（`tsc -p tsconfig.web.json` / `tsc -p mobile/tsconfig.json`）。
- **静态门禁全绿**：`check-reuse`（R1 157 符号，无第二份实现）、`arch-budget`（本任务文件 0 违规）、`hooks-guard`（1104 文件）、`scope:check`（改动面检查通过）。
- **待用户实测**：手机端隐藏变更行条 → 同一回合让 AI 继续编辑文件 → 行条应在 ~2s 内自动重现；重进会话时已隐藏行条**不应**闪烁复活；桌面端 `ChangesBar` 隐藏与重现行为与手机端一致。

---

### 四、行为口诀

**「隐藏记活动，变化才醒；台账三拍稳，快旧不回头；双端一真源，叶子不取数」**

---

### 五、变更提交态分层与已提交保护闸（2026-11-28 追加）

#### 1. 用户诉求与判据

用户问「文件变更 rail 和文件变更 tab，如果文件变更已经 commit 了，要怎么显示呢？要考虑各种情况，比如变更的文件只 commit 了其中一部分等情况，怎么设计页面与交互」，并拍板：**1B** 全部提交时保留弱化完成态行条（用户想隐藏自己隐藏）；**2A** 待提交区区分「已暂存 / 部分已提交 / 已忽略」；**3A** 已提交文件隐藏回退按钮、Diff 严格只读；**双端同步**。

**判据：功能设计遗漏**（不是纯代码 bug）—— 变更清单自始只规划了**影子 diff「本会话累计改了什么」**这一维，从未规划**「相对真实 Git HEAD 已提交了什么」**：

- 全部 `git commit` 后清单与待办角标照旧、`[全部回退]` 仍可点 —— 一点就把刚提交的代码在工作区反改脏；
- 部分提交（`git add` 暂存 / `git add -p` / commit 后再改 / `git rm --cached` 后转忽略）与「完全没提交」被算成同一档，rail 汇总与 Tab 角标无法解释；
- 已提交文件沿用了未提交文件的交互（可回退），与「已接受即只读」的既有语义不一致。

#### 2. 共享真源（`src/shared/changesVisibility.ts` / `src/shared/i18n/changes.ts`）

- 新增 `ChangeGitState`：`uncommitted` / `staged` / `partial` / `committed` / `ignored`（**省略 = 非 Git / 0 commit 空仓 / 嵌套仓 / `tracked:false` / 探测不可得**，端上零噪音）。
- 新增 `summarizeChanges`（双端唯一口径）：`uncommitted` / `committed` 分组、`uncommittedCount` / `committedCount`、`allCommitted` / `partialCommitted`、**`pendingCount`**（Tab 角标：既未 accepted 也未 committed）、`acceptedOnlyCount`、**`activeAdds` / `activeDels`**（部分提交时只计未提交的 `tracked` 文件，全部提交时计全部 `tracked` 文件）与 `totalAdds` / `totalDels`。
- `changesSignature` 追加第五段 `gitState`（**缺省严格保持旧四段**，向后兼容既有隐藏记忆与签名断言）；`gitState` 变化即视为清单真更新，`git reset` / 新提交后行条自动回弹。
- 共享 i18n 新增 `wsCommittedFile` / `wsCommittedTip` / `changesStagedChip|Tip` / `changesPartialChip|Tip` / `changesIgnoredChip|Tip` / `wsAcceptUncommittedTitle` / `wsRevertUncommittedTitle`（批量入口明示「已提交文件不受影响」）。

#### 3. 主进程唯一探测（`src/main/worktree/sessionGitState.ts`）

- **分类口径**：`git status --porcelain -z --no-renames`（显式 `-unormal`，兼容 `status.showUntrackedFiles=no`；折叠未跟踪目录用 `-uall --ignored=traditional` 甄别叶子文件）+ `baselineGitHead..HEAD` 已提交集 + 作用域 `--ignored=traditional`：
  - `committed`：洁净、未命中忽略；**已知基线时必须确认该路径确在基线后的提交集内**（零提交时删除未跟踪草稿 / 把预脏文件改回旧 HEAD / `skip-worktree` 一律**不**标 committed，仍可从影子快照回退）；
  - `partial`：仍在 porcelain 脏集里，且基线之后该路径已产生提交（`git add -p` 或提交后再改）；
  - `staged`：仅暂存区脏（`M ` / `A ` / `D `），工作树干净且基线后无提交；
  - `uncommitted`：工作树有改动 / 未跟踪 / 冲突（含 ` A` intent-to-add）；
  - `ignored`：**只认 `!!`**（折叠未跟踪目录要用 `-uall --ignored=traditional` 甄别叶子文件，非 `!!` 脏码回落到脏态分类，防 TOCTOU 误标「已忽略」）。
- **只读与安全**：全链路 `GIT_OPTIONAL_LOCKS=0`；`readSessionPathCandidates` 对祖先目录与**叶节点符号链接双向 `realpath`**，逃出仓库根 / 指向嵌套 Git 仓 / 子模块一律返回 `null`（不计提交态、不放行安全闸）。
- **多根与多基线**：`roots` 按仓分组各自探测；`baselineGitHeads`（root → sha）优先于单根 `baselineGitHead`；同仓挂接子会话（赛马 Builder / XAgent）由 `ChangeTracker.baselineGitHeadForPath` 按 `resolveOwner` 解析条目归属会话的基线，**同一仓内的不同基线各算各的**；`baselineGitHeadsFor` 按 `pathKeyOf` 去重且宿主优先。
- **稳健性（审核加固）**：
  - 所有 git 调用固定 `LC_ALL=C, LANGUAGE=C`（中文系统下 `fatal: 不是 Git 仓库…` 不再被误判为探测失败而禁止一切回退/接受）；`gitRaw` 补 `maxBuffer: 256MiB`（与 `gitReadExact` 同口径，大仓 `git diff --name-only` 不再撞 Node 默认 1MiB）；
  - `HEAD` **前后一致采样**：`git status` 前后两读 HEAD，漂移重试一次，连续漂移判 `checkFailed`；`fresh`（安全闸）在分类结束后再无条件复核一次 HEAD（含全部为脏态的早路径）；
  - 已提交集的**方向判定**：`merge-base --is-ancestor` 双向探测；HEAD 越过基线向后 reset / 跳到无关分支不误判；`amend` 用 `isLikelyAmendChainOfBaseline` 沿第一父链找到紧邻 `baseline^` 的首提交并核对父提交与作者身份/时间（`amend` 后再普通 commit 仍算已提交）；
  - 损坏 `.git/HEAD` 与真实非 Git 目录分开判定（向上 `.git` 标记 + 已知基线 sha）；非 Git 目录与空仓**不置 `checkFailed`**，探测异常/超时才置位供安全闸 fail-closed。
- **单飞与新鲜度**：非 `fresh` 调用按「根 + 基线 + 条目集合」签名共享在飞 Promise（双端多实例只发一轮 git）；`fresh:true` 跳过共享表与 5s `diffStatCache` 现查 —— **安全闸读提交前在飞承诺会漏掉刚提交的文件**；`ChangeTracker.clearDiffCaches` 用 `diffCacheEpoch` 隔离旧在飞回写。

#### 4. 已提交保护闸（`src/main/engine/session/sessionLifecycleOpsCoordinator.ts`）

- `changesRevert` / `changesAccept` 先 `listMerged(..., { fresh: true })` + `baselineGitHeadForPath` 逐条带归属基线分类，剔除 `committed` 后执行；**`force = true`、单文件入口、旧台账 `accepted` 一律不豁免**（旧台账无 `baselineGitHead` 时用非 accepted 洁净条目的兼容判定兜底锁定已提交文件）。
- 候选路径同时纳入 `touchedPathsFor` 全集（不依赖 `changesList` 的 5s 缓存口径），防「缓存里没有这条 → 安全闸漏拦」。
- 分类 `checkFailed` 时抛本地化错误「无法确认文件 Git 提交状态，已中止回退以保护已提交内容」；桌面 `WorkspacePanel` 用 `showToast` 透出中止原因并复位「全部回退」二次确认态，绝不静默无反馈。

#### 5. 双端展示与交互

**桌面**（`ChangesBar` / `railRow.tsx` / `RightDock` / `WorkspacePanel` / `DiffView` / `useChangedFiles`）：

- **1B 全提交**：行条保留弱化完成态（`FileDiff` 绿图标 + 淡化统计，`✓ N 个变更已全部提交`），仍可手动隐藏（EyeOff）；隐藏后靠签名（含 `gitState`）监听，`git reset` / 再编辑会自动回弹。
- **部分提交**：汇总位显示 `N 个待提交 · M 已提交`，`+/-` 只统计未提交文件；展开后待提交行在上，底部 `▸ 已提交 (M)` 默认折叠（行条矮，折叠头不挤压清单）。
- **2A 微标**：`staged` → `已暂存`、`partial` → `部分已提交`、`ignored` → `已忽略`（中性 chip，普通未提交不贴标）；`accepted + committed` 直接归已提交，不重复贴绿标。
- **3A 只读**：已提交行隐藏 ✓/↺；`DiffView` 挂「已提交」徽标、隐藏回退按钮，仍可看完整文件与行批注；`partial` 在头部下方常显「展示本会话累计改动」轻提示（不再只靠 hover Tip）。
- **角标与分组**：`RightDock` 变更 Tab 角标 = `pendingCount`（排除 accepted 与 committed）；`WorkspacePanel` 列表分「待提交 / 已提交」两组，顶部 `[全部接受] / [全部回退]` Tooltip 明示只作用未提交文件，`openDiff.accepted` 不再被「已提交」行污染（`git reset` 后无需关重开即恢复回退钮）。
- **取数纪律**：`useChangedFiles` 只在**进入**变更 Tab 时单拍刷新（离开 Tab 不白拉、不叠加 900/1800ms 补拉）；单飞按 `${sessionId}|${refreshTick}|${worktreeDirtyNonce}` 分槽（显式刷新不被旧在飞请求吞掉），双 effect 共享单调 `reqSeqRef`，旧慢响应不得覆盖新清单。

**手机**（`ChangesStatusPill` / `WorkspaceFilesSheet` / `ChangeDiffView` / `SessionPage` / `SessionOverlays`）：

- 同构 1B / 2A / 3A：行条完成态弱化并可隐藏；变更 Tab 角标 = `pendingCount`；分组「待提交 / 已提交 (M)」可折叠（36px 热区）；已提交行隐藏回退；`partial` 的 `ChangeDiffView` 头部下方常显轻提示。
- `ChangeDiffView` 只在 `(sessionId, path)` 首次加载时重置展开态与定位首个改动块（在途刷新不收起已展开行、不拉回顶部）；切文件先 `setData(null)` 再加载（不闪上一文件统计、首屏定位不被提前锁死）；`diffRefreshKey` 纳入 `changesRefreshTick`，同增删行数的外部改盘也能重拉正文。
- **跨会话零帧隔离**：`SessionPage` 的变更状态按 `{ sessionId, entries, loaded }` 派生（切会话当帧即视为未加载，不闪上一会话的文件）；`SessionOverlays` 用 `wsMeta.id === sessionId` 零帧守卫，抽屉首帧不会组合「B 的 sessionId + A 的 meta」。
- **父子单源刷新**：`onRequestRefreshChanges` 返回 `{ entries, applied }`，父页统一仲裁请求序号；被顶替（`applied=false`）时抽屉保持 loading 等新请求落地，旧请求失败也不覆盖屏幕上的有效清单；卸载/退出变更 Tab 递增序号屏蔽在飞回包。

#### 6. 验证与待实测

- 定向 `npx vitest run` **19 文件 / 328 例全绿**：`src/main/worktree/sessionGitState.test.ts`（分类 + 中文 locale 非 Git、`core.ignorecase`、符号链接、嵌套仓、HEAD 漂移 / 损坏、amend 链、多基线）、`src/main/engine/session/sessionLifecycleOpsCoordinator.changes.test.ts`（部分提交分组、批量/单文件/force 均跳过已提交、同仓挂接子会话早基线、真 `ChangeTracker` 产出 `ignored`）、`src/renderer/src/components/workspace/WorkspacePanel.committed.test.tsx`、`mobile/src/components/workspace/WorkspaceFilesSheet.committed.test.tsx`、`ChangesBar.chips` / `ChangesStatusPill` / `DiffView.layout` / `rails.conformance` / `i18nParity` / `i18nEnglishPurity` / `packGate.smoke` 等；最后一笔修正后 3 组后端套件 39/39 复跑绿。按契约 417 **未跑全量**。
- `npm run typecheck` 四段 exit 0（含 `hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `check-deps` / `rpc-wire-parity` 等全链静态守卫）；`npm run lint` 通过；改动文件 `oxlint --deny unused-vars --deny no-floating-promises` 0/0。
- **待用户实测**：① 改动 4 个文件后分别 commit / 仅 `git add` / 提交后再改 / 命中 `.gitignore` → rail 显示 `3 个待提交 · 1 已提交`（行数只计未提交），待提交行出现对应微标，批量回退只动 3 个；② 全部 commit → 行条转弱化完成态，点已提交文件 Diff 无回退钮；在外置终端 `git reset --mixed HEAD~1` 后切回窗口，行条自动回弹且无需重开 Diff 即恢复回退钮；③ 中文系统下的非 Git 目录会话，接受 / 回退均正常（不再被安全闸误杀）；④ 手机端从有变更的会话直接跳到另一会话，rail 与变更抽屉不闪旧会话文件。

#### 7. 行为口诀

**「提交了就只读回顾，没提交的才进待办；部分提交只算剩下的账，回退永远不碰 commit 过的文件」**
