# 4.349 文件变更 rail 隐藏后自动重现（编辑活动维度 + settle 补拉 + 双端单一真源收敛）

> 对应源码：
- 共享层：`src/shared/changesVisibility.ts`、`src/shared/changesVisibility.test.ts`
- 桌面端：`src/renderer/src/components/workspace/useChangedFiles.ts`（新）、`src/renderer/src/components/useChangesRailState.ts`（新）、`src/renderer/src/components/workspace/WorkspacePanel.tsx`、`src/renderer/src/components/ChangesBar.tsx`、`src/renderer/src/components/Composer.tsx`、`src/renderer/src/components/RightDock.tsx`、`src/renderer/src/components/MessageItem.tsx`
- 移动端：`mobile/src/pages/SessionPage.tsx`、`mobile/src/components/ChangesStatusPill.tsx`、`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`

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
