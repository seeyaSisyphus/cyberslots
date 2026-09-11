# 4.122 会话级 Git Worktree 独立工作区隔离开发与安全合流全链路（v2）· 零污染独立检出 · 冲突零副作用预演与隔离区解决 · 纯 FF/CAS 原子合流 · 跨端支持

## 1. 需求与背景

在传统 AI 编程助手模式下，Agent 对工作区文件的编辑、命令执行、重构与测试直接落在用户当前的主工作目录中。这在实际生产开发中存在诸多严重痛点：
1. **主工作树污染风险**：用户本地可能存在未提交的实验性代码或暂存区修改，Agent 的大批量编辑易与用户未提交修改产生混杂、覆盖甚至丢失；
2. **多会话并发冲突**：用户针对同一仓库并发发起两个不同功能或 bugfix 任务时，同一物理路径下的文件写入会发生严重竞态破坏；
3. **回退破坏性**：若 Agent 出现逻辑走偏，直接在用户工作区做 reset 或回滚可能误伤用户本人的修改；
4. **多分支切换代价大**：在用户主仓库执行 `git checkout` 会导致本地 IDE 重新索引、依赖锁重载、编译缓存失效。

用户诉求：**AI 编写代码应在独立的 Git 分支和隔离检出（Git Worktree）中进行，与用户本地正在进行的工作完全物理隔离；开发并验证通过后，能够一键平滑、安全地合流回主分支。**

---

## 2. 核心架构与设计决策（v2）

Worktree 子系统（主进程 `WorktreeService.ts` 单例，挂载于 `SessionManager`）采用全新的 **v2 架构**，确立了以下核心工程与设计公理：

```
用户主仓库 (checkoutTop) ─────────── 保持零污染、零接触 ──────────┐
  │ HEAD: main                                                 │
  │                                                            │
  ▼ [git worktree add]                                         │ [原子 Fast-Forward]
隔离检出目录 (userData/worktrees/<repoHash>/<branch>/)         │ (ff-only / update-ref CAS)
  │ 分支: cs/MMDD-xxxx                                         │
  │                                                            │
  ├── 1. AI 在此独立写代码、跑命令、做 commit                 │
  ├── 2. 合流时在任务 worktree 里 merge main (基分支)           │
  │      └── 冲突留在隔离区，AI 在自己写代码的上下文里解决 ──────┘
  └── 3. 解决完成/无冲突 ───► 主仓原子推进 ───► 会话反向映射回源目录
```

### ① 独立检出目录落在源码仓库之外
- 检出路径统一落盘于 `userData/worktrees/<repoHash8>/<branch-slug>/`（如 `userData/worktrees/a1b2c3d4/cs-0906-ab12/`）；
- 绝对不在用户工作区或父目录内部创建 `.worktrees/` 文件夹，确保用户主仓库的 `git status` 洁净无痕，杜绝误提交或杀软锁盘。

### ② 按源检出（checkoutTop）去重与混合工作区部分隔离
- **按源检出聚合**：多目录工作区通过 `git rev-parse --show-toplevel` 与 `worktree list --porcelain` 解析 `checkoutTop`；属于同一检出的多个子目录（如 monorepo 内的 `packages/web` 与 `packages/core`）共享同一个 worktree 检出实例，通过 `relCwd` 相对路径动态映射；
- **混合工作区部分隔离**：工作区包含部分 git 仓库与部分非 git 文件夹时，系统对 git 目录创建隔离检出，对非 git 目录安全直通源路径（`mapRootToWorktree` 对未命中条目恒等返回），并通过 `warnings` 向用户明确点名提示。

### ③ 主仓工作树零接触原则（合流方向创新）
按主仓工作树零接触原则，合流过程绝不在用户当前主工作树中执行 `git merge`，彻底规避破坏用户未提交暂存区的风险：
1. **隔离区内解决冲突**：在任务自己的 worktree 内部执行 `git merge <baseBranch>`；
2. **冲突留在隔离区**：若发生冲突，现场完整停留在 worktree 内（`MERGE_HEAD` 与未合并文件清晰保留）；AI 在自己刚刚写过代码的上下文与依赖环境中运行，可通过一键「AI 解决冲突」自动修复，或由用户介入排查；
3. **主仓原子 Fast-Forward**：worktree 内合并完成或两分支本来就可平滑快进时，主仓基分支对任务分支必然是纯 fast-forward 关系：
   - 若基分支在源侧有检出：执行 `git merge --ff-only <taskBranch>`；
   - 若基分支在源侧当前无检出（纯 bare 或 detached）：通过 `git update-ref` 带 CAS（Compare-And-Swap，旧 hash 校验）直接原子推移指针，完全不触碰任何物理工作树；
4. **零副作用冲突预演**：在合流前，通过 `git merge-tree --write-tree`（Git $\ge 2.38$）在底层内存树中做零副作用预演，不碰工作区和索引即可精准拿到冲突文件列表。

### ④ 附着现有分支（existing 模式）
用户若在既往会话中创建了 `cs/*` 任务分支并选择保留，新会话可以直接选择「附着已有分支」；系统补建 worktree 检出，并将 `managed` 标记为 `false`（该检出归属会话，但分支属于用户资产，会话删除时绝不删除该分支）。

### ⑤ Fork = 开新方向（复制语义）
- 隔离会话执行 Fork 操作时，`forkFrom` 会从父任务分支的实时 tip 检出全新分支 `cs/MMDD-yyyy` 并创建新独立检出；
- 携带未提交改动：自动扫描并迁移父会话 worktree 中的未提交修改；原父会话及其分支原样不动；
- 切换引擎（Switch Engine）或 Sidechat 分支则共享原检出，实现同任务平滑接力。

### ⑥ 中途无缝迁移（WT-43）
普通未隔离会话在执行过程中若用户希望切换到隔离模式，支持一键中途迁移：
- 从当前源仓库 HEAD 创建新任务分支与 worktree 检出；
- 调用 `carryChanges`：通过 `git diff --binary` 打出已跟踪改动补丁并在新检出中 apply，同时复制 untracked 新建文件（自动过滤 `.git` 与 `.gitignore` 规则）；
- 迁移失败时全量回滚清理，保障源仓库与数据完整性。

### ⑦ 恢复与自愈保障（ensureAlive）
- 会话懒唤醒或应用重启时，若 worktree 检出目录被意外删除，系统按分支名称原位自动重建检出；
- 若分支已被外部强制删除，抛出类型化错误 `WORKTREE_BRANCH_MISSING`；源仓库丢失抛出 `WORKTREE_SOURCE_MISSING` —— 绝不静默回退至主仓库写盘。

### ⑧ 删除安全预检（precheckDelete / cleanup）
会话删除前，系统首先发起预检：
- 检查是否存在未提交的脏文件（`git status --porcelain` 截断前 50 条）以及是否存在尚未合并至基线的新增提交；
- 存在未合流修改时弹窗警示并要求用户二次确认；
- 用户确认删除后：若分支有未合流提交，系统保留 Git 分支只销毁 worktree 物理检出；仅当无新增提交或已完全合流时，才一并清除 `cs/*` 任务分支。

### ⑨ 并发安全红线
所有只读 Git 操作（`status` / `diff` / `worktree list`）一律强制注入环境变量 `GIT_OPTIONAL_LOCKS=0`，彻底杜绝后台状态扫描与 Agent 自身的 `git commit` 争抢 `.git/index.lock` 引发的假死。

### ⑩ 检出删除 junction/symlink 摘链防护（stripLinks，2026-09-11 补齐）
- **红线**：`git worktree remove --force` 在 Windows 会**穿透 junction 删除目标内容**（本机五路删除实测：pwsh `Remove-Item -Recurse`、cmd `rd`、Git Bash `rm -rf`、Node `fs.rm` 均不穿透只解链，唯独 git 穿透）；会话在检出里手工建的 `node_modules` junction（指向主仓依赖目录，便于在检出内跑 tsc/vitest）曾导致合流/清理连环五次清空主仓 `node_modules`；
- **防护**：`removeCheckout` 执行 git 强删前先 `stripLinks(path)` 递归摘除检出内全部 symlink/junction——`lstat` 判定（junction 在 Dirent 层误报为 directory），只 `unlink` 解链、绝不触碰链接目标；真实 `node_modules` 目录不进入（巨型依赖树无检索价值，外链不会藏在里面）；
- **回归测试**：`WorktreeService.test.ts` 在检出内埋根 + `mobile/` 两级 junction 指外部目录，`cleanup` 后断言检出已删、目标内容完好。

---

## 3. 界面交互与双端功能闭环

### 桌面端体验
1. **新建会话页（`NewSessionView` / `WorkspaceDialog`，2026-09-11 演进，详见 §4.150）**：
   - **常驻置顶与偏好记忆**：Worktree 隔离开关（`WorktreeToggle`）直接常驻于引擎选择器正下方居中展示，偏好实时存入 `localStorage`（`cyberslots:new-session-worktree`）；
   - **一步直达开启会话**：点击 PROJECTS 历史项目、WORKSPACES 历史工作区或选定文件夹直接发起创建进入会话，移除多余确认条与开始按钮；选非 Git 目录弹轻量对话框（`DialogFrame`）支持一键以普通模式创建；
   - 点击分支切换图标可展开分支选择器（`WorktreeBranchPicker`），自由选择「创建新分支 `cs/...`」或「附着现有 `cs/*` 分支」；
2. **会话顶栏与合流面板（`ChatView` / `WorktreeMergePanel`）**：
   - 顶部工具栏展示 Worktree 分支胶囊（`GitFork` 图标 + 分支名 + 变更状态）；
   - **分支胶囊三色待处理高亮与懒拉预检（`WorktreeBranchChip.tsx`，2026-09-11 演进）**：胶囊已拆为独立组件，按隔离区状态着色——冲突解决中琥珀（warn）/ 有待提交改动（dirty）或待合流提交（ahead）金色（accent）/ 干净中性灰，与移动端头部徽标同口径；高亮数据为组件自懒拉 precheck（进入/切换会话 + 回合收尾 + 程序化提交 nonce 三触发，token 丢弃切会话后迟到响应），刻意不读 `worktreePending` 汇总表（无 dirty 维度，表达不了「代码待提交」）；Tip 悬浮层同步展示状态行（「冲突解决中…」/「隔离区有 N 个提交待合流 · 未提交改动」）；
   - 点击唤出通透毛玻璃合流面板，展示预演结果（无冲突 / 待合并 / 冲突中）；
   - 发生冲突时，提供「让 AI 解决冲突」专属动作，自动组装冲突文件路径与上下文提示词发送至输入流，由 Agent 在隔离区内解决冲突并验证；
   - 合流成功后提示同步完成，支持一键将当前会话切回源主目录或保留隔离；
3. **删除与迁移弹窗**：
   - `WorktreeDeleteDialog`：直观展示未提交文件列表与提交数，提供保留分支安全删除选项；
   - `WorktreeMigrateDialog`：普通会话一键安全迁移至隔离工作区。

### 移动端体验
1. **首页新建抽屉同构（`mobile/src/pages/HomePage.tsx`，2026-09-11 演进，详见 §4.150）**：
   - 引擎选择器正下方常驻隔离开关（偏好存 `cyberslots:mobile-worktree`），点击项目/工作区/选定目录一步直达秒开会话；非 Git 目录弹出毛玻璃 `ConfirmDialog` 确认框；
   - **目标级创建状态分流（`creatingTarget`）**：彻底解除点项目误触发 Chat 卡 BrandSpinner loading 动效的缺陷，被点击项目/工作区就地微光高亮并展示 Spinner，底部动态提示目标工程名；
2. **移动端会话页与合流抽屉（`mobile/src/pages/SessionPage.tsx` / `mobile/src/components/WorktreeMergeSheet.tsx`）**：
   - **顶栏分支徽标升级**：顶部工具栏动态呈现 Worktree 分支胶囊（`worktreeBranch`），点击直接唤出贴底通透的 `WorktreeMergeSheet` 合流抽屉，告别仅 Toast 的只读限制；
   - **输入框上方合流行条与忙碌解耦（`WorktreeMergeBar` / `SessionPage`）**：输入框上方 rails 区（与队列/赛马/目标横条同槽位）在隔离区有待合流提交或处于冲突态时浮现，展示提交数、冲突告警与标准定宽插槽内的「合并」及 ChevronRight 图标；**会话忙碌时仅将左侧图标切换为 BrandSpinner 动效，文案恒定保持真实合流状态**（彻底废除误导性的「AI 正在处理…」顶替文案，消除用户误判 AI 正在自动合流的痛点）；
   - **抽屉状态机全量镜像与精细反馈**：抽屉按 Git 实时预检分流呈现：
     - **未提交改动（dirty）与 noop 反馈**：展示脏文件清单；单仓时提供无边框提交标题输入框，点击「让 AI 提交」一键派发并收起抽屉；支持「立即提交」快速提交，提交结果重构为 `done`（展示提交标题与 commit hash）与 `noop`（工作区已是干净状态时显式给出中性提示）状态机；
     - **冲突解决中（conflict）**：列出未解决冲突文件清单，支持一键「让 AI 解冲突」以及带两段防误触确认的「放弃合并」；
     - **可合流（mergeable）与 600ms 成功自动关闭**：展示提交计数、基线前进提示与冲突预演，支持「合并后删除隔离区并回到主目录」勾选（非末引用时安全置灰并给出说明），主按钮一键合流并自动 finalize；合流成功或纯清理成功后主按钮就地过渡为绿色 Check 成功态、条目带绿勾与短哈希，600ms 延迟平滑自动收起抽屉并弹出全局 Toast；
     - **已被基线包含（nothingToMerge / alreadyMerged）**：提示「已并入基线」，末引用时提供「清理并回主目录」；
     - **阻断状态（blocked）**：主仓库存在未提交修改（baseDirtyFiles）时明确引导「请在电脑端主仓库提交或 stash 临时改动」；
   - **主进程提示词装配零漂移与只提交不修改红线（`worktree.mergeDispatch` / `worktreeMergePrompt.ts`）**：AI 提交与解冲突的提示词统一在主进程读取桌面设置中的模板（`settings.worktreePrompts`）与全局语言偏好，在服务端拼接后复用 `sessionSend` 原路投递；**在 dirty 提交提示词中注入严格红线约束**：禁止新建、编辑、删除任何代码文件、配置或注释，禁止执行格式化或 lint --fix 等改写命令，审查发现问题仅在回复说明、绝不顺手修改，防污染任务分支；
   - **合流成功即时感知**：合流成功后服务端显式补推 `session.updated`，移动端触发 `invalidateMessages` 重拉，消息流中即刻呈现 ✅ 系统合流总结公告，会话就地变回源目录普通会话。
   - **徽标色调快照驱动与投影 SSOT 收口（`remoteService.ts` / `SessionPage.tsx`）**：顶栏徽标三色（冲突琥珀 / 待合流或未提交金色 / 干净中性灰）的唯一数据源收敛为移动端共享 `pendingMerge` 快照（同桌面 Sidebar `worktreePending` 口径）——首页聚合拉取与本页 precheck 回写双通道保鲜，进入会话**首帧即正确着色**（无 precheck 往返灰窗）；快照缺失（未曾拉取/旧桌面）降级中性灰不误导。同时删除 `remoteService.ts` 内过期的本地 `toSummary()` 拷贝，`session.updated` 事件推送统一改用 `settingsProjection.toSessionSummary` 单一权威投影，根治引擎唤醒事件推送缺 `worktreeBranch` 字段导致「徽标消失→列表响应回来又重现」的闪烁；precheck 返回 null（非隔离会话）不回写快照。
---

## 4. 关键改动文件

| 模块 / 路径 | 核心作用 |
|---|---|
| `src/main/worktree/WorktreeService.ts` | Worktree 核心服务单例，实现创建、恢复、预检、合流预演、原子推进、中途迁移与迁移修复 |
| `src/main/worktree/WorktreeService.test.ts` | 覆盖单目录、子目录、同仓多目录、非 git 混合、删除预检、恢复自愈与 junction 摘链穿透回归等 13 项系统级单测 |
| `src/main/worktree/WorktreeMerge.test.ts` | 覆盖纯 FF、update-ref CAS 防竞态、merge-tree 预演、冲突解决、abort、existing 附着、迁移携带等 18 项合流单测 |
| `src/shared/worktreeMergePrompt.ts` | AI 解决合流冲突与 dirty 提交提示词模版与生成器，注入「只提交不修改任何代码/配置/注释」红线（含单测覆盖） |
| `src/main/engine/SessionManager.ts` | 接驳 Worktree 创建、fork、delete、resume、migrate 生命周期与错误兜底 |
| `src/main/ipc.ts` / `src/shared/ipc.ts` | 定义并注册 10 项 Worktree 专属 IPC 通道与数据结构（inspect, merge, delete-precheck 等） |
| `src/main/remote/rpcHandler.ts` / `src/shared/remote.ts` | 注册 5 项远程合流 RPC（`worktree.mergePrecheck/Apply/Abort/Finalize/Dispatch`），复用 `SessionManager` 忙闸（4009）、末引用卡口与热重启编排；服务端拼装提示词 |
| `src/main/remote/remoteService.worktreeMerge.test.ts` | 覆盖不可见会话 4004、非 worktree、busy 4009、AI 提交/解冲突提示词装配、finalize 补推等 10 项 RPC 单元测试 |
| `mobile/src/rpc/protocol.ts` / `mobile/src/rpc/client.ts` | 移动端 Worktree 合流协议类型与 30s 动态超时覆盖 |
| `mobile/src/components/WorktreeMergeSheet.tsx` | 移动端贴底合流抽屉组件，全量镜像桌面状态机、无硬线视觉规范、dirty noop 反馈与成功后 600ms 自动关闭 |
| `mobile/src/components/WorktreeMergeSheet.test.tsx` | 移动端合流抽屉 14 项单元测试（覆盖 loading / dirty 自定义标题 / conflict 两段放弃 / mergeable / cleanup 置灰 / quickCommit noop 与成功态） |
| `src/renderer/src/components/WorktreeToggle.tsx` | 桌面端 Worktree 隔离开发开关组件 |
| `src/renderer/src/components/WorktreeBranchPicker.tsx` | 桌面端已有任务分支附着选择器 |
| `src/renderer/src/components/WorktreeMergePanel.tsx` | 桌面端合流状态机面板、冲突展示、dirty 快速提交（done/noop 反馈）与一键合流交互控制 |
| `src/renderer/src/components/WorktreeMergeBar.tsx` | 桌面端会话内合流行条，busy 时 BrandSpinner 与真实合流状态解耦展示（含单测） |
| `src/renderer/src/components/WorktreeDeleteDialog.tsx` | 桌面端会话删除未合流数据安全阻断与确认弹窗 |
| `src/renderer/src/components/WorktreeMigrateDialog.tsx` | 桌面端中途迁移至隔离工作区确认弹窗 |
| `mobile/src/components/WorktreeToggle.tsx` | 移动端新建会话工作区隔离抽屉开关组件 |
| `mobile/src/pages/HomePage.worktree.test.tsx` | 移动端 Worktree 开关预查与创建会话 8 项单元测试 |
| `mobile/src/pages/SessionPage.worktreeBadge.test.tsx` | 移动端顶栏 Worktree 分支徽标点按唤出抽屉与 rails 行条交互单元测试 |
| `src/renderer/src/components/WorktreeMergeBar.test.tsx` | 桌面端合流行条可见性与 busy 解耦单元测试（7 项全部通过） |
| `src/renderer/src/components/WorktreeBranchChip.tsx` | 桌面端顶栏分支胶囊独立组件：三色待处理高亮（冲突琥珀 / 待提交或待合流金色 / 干净中性）+ precheck 懒拉三触发纪律 |
| `src/renderer/src/components/WorktreeBranchChip.test.tsx` | 分支胶囊高亮单元测试（7 项：dirty 金 / ahead 金 / 冲突琥珀 / 干净中性 / IPC 失败兜底 / 两种触发重拉） |

---

## 5. 验证结果

1. **服务层与合流全链路测试**：
   - 运行 `npx vitest run src/main/worktree/`，全量 31 项测试通过（13/13 WorktreeService，18/18 WorktreeMerge）；
   - 验证覆盖纯 FF 合流、CAS 原子引用保护、`merge-tree` 冲突预演、conflict 状态恢复、abort 回退、中途迁移二进制补丁携带、fork 实时 tip 派生以及 junction 摘链穿透回归（检出内埋两级 junction 指外部目录，cleanup 后目标内容完好）等全部边界。
2. **移动端与交互单测**：
   - 运行 `npx vitest run mobile/src/pages/HomePage.worktree.test.tsx mobile/src/pages/SessionPage.worktreeBadge.test.tsx src/renderer/src/components/WorktreeMergePanel.test.tsx mobile/src/components/WorktreeMergeSheet.test.tsx src/main/remote/remoteService.worktreeMerge.test.ts`，全量单测全部绿标通过（新增 18 项合流相关测试）；
   - 徽标快照收口后续验证：`SessionPage.worktreeBadge.test.tsx` 7/7 PASS（新增「pendingMerge 快照有待合流：precheck 未回前徽标首帧即金色（无灰窗）」与「precheck 回写快照：快照金色但 precheck 干净 → 徽标回落中性灰且快照被纠正」2 项用例）；`SessionPage` 全部 16 文件 42 例、`remoteService.worktreeMerge` 12 例与 `settingsProjection` 6 例全部通过，`npm run typecheck` 双配置零错误；
   - 桌面端顶栏分支胶囊（2026-09-11）：`WorktreeBranchChip.test.tsx` 7/7 PASS（dirty 金 / ahead 金 / 冲突琥珀 / 干净中性 / IPC 失败兜底 / 两种触发重拉）；全量 `npm test` 302 文件 / 2217 用例与 `npm run typecheck` 全部通过。
3. **远程 RPC 与跨端编排**：
   - `remoteService.worktreeMerge.test.ts` 10/10 PASS，验证了跨端忙闸保护、主进程统一提示词组装与 finalize 后 `session.updated` 即时广播机制。
4. **架构规范守卫**：
   - 在 `AGENTS.md` 中固化「会话级 Git Worktree 隔离开发规范」：落盘路径约束、主仓工作树零接触原则、纯 FF/CAS 原子合流以及 `GIT_OPTIONAL_LOCKS=0` 并发锁保护。

---

> [← 返回功能索引](../index.md)
