# 4.378 用户交互状态中心与第一档 UI 偏好收编（Rail 按对话记忆 · 右栏宽度 · 双端视图偏好）（2026-12-12）

## 1. 背景与用户诉求

用户在使用中提出：「各个 rail 的展开折叠状态应该和对话挂钩的，比如展开了某个 rail，下次回来还是展开的」，随后要求「专门做个保存用户操作状态的中心，提供这种用户个性化记录的功能，统一架构」，并追问「还有哪些状态需要存到这里」；确认分层后要求「第一档都处理好」。

本模块是这两批改动的 as-built 说明：

* **第一批**：用户交互状态中心 v1 —— Rail 展开/折叠按会话记忆、右侧面板宽度并入中心、双端同源。
* **第二批（第一档）**：把已散落在各组件 `localStorage` 的桌面/移动端 UI 偏好收编进中心，旧 key 与原编码保持不变；移动端需要按 host 隔离的组状态改用带版本信封的新 key。

---

## 2. 判据：功能设计遗漏

* **Rail 展开态只规划了「组件本地 state」**：桌面 `CronRail` / `QueuePanel` / `PlanWidget` / `BackgroundRail` / `TowerRail` / `SwarmRail` / `ShadowGitRail` / `ChangesBar` / `SessionLinkLoopRail` / `RaceStatusPill`，移动端各 Pill，展开/收起几乎都是 `useState`；切走会话再回来（或重启）即回默认。同一交互的「用户选择」从未被规划成会话级数据。
* **「用户选择」与「临时状态」没有分层**：行条隐藏离场、业务不可展开、赛马换场自动复位等路径会顺手 `setOpen(false)`；若直接持久化展开值，会把「暂时看不到」误记成「用户要收起」。属「状态归属只规划了展示层一种」。
* **右栏宽度已有独立 store，但与新的 Rail 状态各自一套**：`rightDockLayoutStore.ts` 自带解析、失败恢复、对账与生命周期逻辑；新增 Rail 状态若再写一套，会形成第二套存储约定。
* **其余 UI 偏好散落在组件内**：侧栏宽度/折叠、工作区与项目组折叠、隐藏空组、Diff 布局、变更列表宽、网页调试/下载抽屉高、调试类型过滤、隐藏预检、保留日志、书签栏、移动端首页排序/分组/隐藏空组/归档分组/折叠/阶梯——读写点分散，校验宽严不一；移动端的折叠/阶梯 map 还是**无 host 维度**的旧 key，换主机后组状态会串。
* **归档页排序/滚动/flat-group 分页**属 PWA 运行期视图状态，刷新回默认是既有产品语义，本轮**刻意不持久化**（避免把「临时看归档」固化成长期偏好）。

---

## 3. 架构：共享纯逻辑 + 双端中心 + 统一 Hook

```text
src/shared/interactionState.ts（纯类型/编解码/复制/对账，无 DOM）
        ↑                                   ↑
renderer interactionStateStore + useRailExpanded    mobile interactionStateStore + useRailExpanded
        ↑
rightDockLayoutStore.ts（仅 re-export，公开 API 不变）
```

* **桌面物理键**：`cs.ui.railOpen.v1`，形状 `{ v: 1, h: { host: { sessionId: { feature: { v, t, k? } } } }, d?: { host: { sessionId: deletedAt } } }`。
* **host 分域**：桌面固定 `desktop`；移动端 `hostId || 'unpaired'`，同一份存储可保留多 host，不做会话列表对账。
* **feature 键**：`railId` 或 `railId.section`（如 `changes.committed` / `changes.ignored` / `race.members` / `race.artifacts`）。
* **`t`**：端侧单调交互时钟，保证同毫秒连点也严格递增；用于跨标签页合并、过期对账与删除墓碑比较。
* **`k`**：实例守卫（赛马 `raceId`）。实例不匹配时按「无用户覆盖」处理，绝不把上一场的选择继承给下一场。
* **解析五态**：`empty` / `ok` / `corrupt` / `future-version` / `read-threw`。`corrupt` 先备份一次 `${key}.corrupt`；`future-version` 与读失败转只读，**绝不回写覆盖**；读失败允许后续重读合并。
* **写失败**：保留本次运行的内存值（界面仍按用户选择显示），只记节流告警，不伪装已落盘。
* **生命周期**：显式 fork / 切引擎复制一次后独立；sidechat 不继承；删除会话清理；完整会话列表回包按 `requestedAt` 对账（请求之后新建/复制的状态不被旧回包删除，同一会话任一 entry 够新就整会话保留）；移动端无完整权威列表，按最近操作时间做 300 会话有界 LRU，绝不当删除对账；跨标签页按 entry `t` 合并、墓碑先过滤旧 entry。

### 3.1 唯一有效值公式

```ts
open = canExpand && !suppressed && (stored ?? defaultExpanded)
```

* 只有**用户动作**调用 `toggle` / `setExpanded` 写偏好。
* `canExpand=false`（业务不可展开）与 `suppressed=true`（隐藏离场/换场过渡）只压**有效值**，不清除用户偏好；恢复后读回原选择。
* 队列默认展开（`defaultExpanded: true`），其余 Rail 默认收起；新入队/清空后再入队**不再自动展开**，手动收起优先。

---

## 4. Rail 收编清单

**桌面（10 类 / 13 个 feature）**：`queue`、`plan`、`cron`、`background`、`tower`、`swarm`、`shadow`、`changes`（root / `committed` / `ignored`）、`sessionLink`、`race`（`members` / `artifacts`，带 `raceId` 实例键）。

**移动端（8 类 / 9 个 feature）**：`queue`、`plan`、`background`、`tower`、`swarm`、`shadow`、`sessionLink`、`race.artifacts`（带 `raceId`）。

* 移动端 `changes` / `cron` / `workflow` / `goal` / `live` / `interrupted` / `merge` 是 Sheet / Dialog / 触发器，不是原地展开行条，**不收编**。
* 移动端原先 `onBeforeDismiss` 里的 `setOpen(false)` 改为 `dismissing` 临时抑制；隐藏动作不写「用户收起」。
* 总控台紧凑卡与主对话共享同一 `sessionId + feature` 键，展开态一致。
* 组件内其余瞬态（Background `detailId`、Tower inbox、Swarm board、Goal 删除确认、赛马产物查看器）保持局部 state。

---

## 5. 第一档 UI 偏好收编

### 5.1 桌面 15 项（原 key / 原编码 / 原默认值 / 原写入时机）

| 偏好 | key | 编码 |
|---|---|---|
| 侧栏宽度 | `cs.sidebarWidth` | 数字 |
| 侧栏折叠 | `cs.sidebarCollapsed` | `'1'` / `'0'` |
| Diff 布局 | `cs.diffLayout` | `side` / `stack` / `inline` |
| 变更列表宽 | `cs.changesWidthPreview` | 整数 |
| 网页调试抽屉高 | `cs.webDebugDrawerHeight` | 正数 / 缺省 |
| 下载抽屉高 | `cs.webDownloadDrawerHeight` | 正数 / 缺省 |
| 调试网络类型 | `cs.webDebugTypes` | JSON 白名单数组，空数组删 key |
| 隐藏预检 | `cs.webDebugHidePreflight` | `'1'` / `'0'` |
| 保留日志 | `cs.webDebugPreserve` | `'1'` / `'0'` |
| 书签栏显示 | `cs.webShowBookmarks` | 缺省 = 开；`'0'` 关 |
| 工作区折叠 | `cs.collapsedWorkspaces` | JSON boolean map |
| 项目组折叠 | `cs.collapsedProjects` | JSON boolean map |
| 一级工作区折叠 | `cs.wsCollapsed` | `'1'` / `'0'` |
| 一级项目组折叠 | `cs.projCollapsed` | `'1'` / `'0'` |
| 隐藏空组 | `cs.sidebar.hideEmptyGroups` | 缺省 = 开；`'0'` 关 |

* 抽屉高度仍由调用方做窗口/范围夹紧；拖拽逐帧写、松手写、`persist:false` 等**写入时机不变**。
* 侧栏宽度读取不再由 `sidebarLayoutStore` 自己解析；`useSidebarLayoutStore` 仍是布局态公开入口。

### 5.2 移动端设备级 4 项（原 key）

`cs.mobile.home.sort`（默认 `status`）、`cs.mobile.home.groupByProject`（默认开）、`cs.mobile.home.hideEmptyGroups`（默认开）、`cs.mobile.archive.groupByProject`（默认开）。

### 5.3 移动端 host map 3 项（新 v1 信封 + 旧键回退）

* `cs.ui.mobile.home.collapsedProjects.v1`
* `cs.ui.mobile.home.groupSteps.v1`
* `cs.ui.mobile.archive.collapsed.v1`

形状 `{ v: 1, h: { hostId: map } }`；`hostId` 为空统一 `unpaired`。

* 新 key **存在**时只读当前 host；**缺失**时才把旧 `cs.mobile.*` map 当作当前 host 回退。
* 首次写入生成 v1；旧键冻结、永不删除，回滚旧版本仍可读。
* 写失败时 `preserveOnFailure`（默认开）保留本运行内的 host override，且**不拿空/默认 map 覆盖磁盘旧值**；future-version 只读。
* 布尔 map 允许空串 key（首页「聊天」位置组）与 `__pinned__`；原型污染键丢弃。`groupSteps` 逐项钳到 `[0, GROUP_VISIBLE_ALL_STEP]`（0~3，全展 = 3）并只保留最近 200 个组。
* 归档页排序、滚动位置、flat/group 分页仍只保留运行期内存，刷新回默认。

---

## 6. 门禁：UI 偏好 key 棘轮

`scripts/interaction-state-guard.mjs` + `scripts/interaction-state-baseline.json`：

* 受管 key 只从 `src/shared/interactionState.ts` 与 `src/shared/uiPreferences.ts` 的 `export const *_KEY` 派生（当前 27 个）。
* 扫描 `src/shared`、`src/renderer/src`、`mobile/src` 的 `cs.*` 字符串字面量；未登记的新 key 变红，源码已消失的基线 key 变红。
* 既有未收编的 13 个遗留 key 冻结在 baseline（`cs.planDismissed` / `cs.changesDismissed` / `cs.shadowRefusalDismissed` / `cs.raceRailDismissed` / `cs.workflowDismissed` / `cs.swarmDismissed` / `cs.towerDismissed` / `cs.contextOverflowDismissed` / `cs.raceNoticeDismissed` / `cs.diffComments.v1` / `cs.externalProjectTarget` / `cs.mobileInterruptedSnooze` / `cs.mobileInterruptedPill.`），只减不增。
* `--selftest` 覆盖「新未登记 key / 过期 baseline / 受管 key 不误报 / 动态 key 家族 / 真实接线」；已接入 `typecheck:web` 与 `run-gates` 的 `ci-static`。
* `scripts/lib/baselineDiff.mjs` 新增 `interaction-state` schema 校验，基线在 PR 中只能收紧。

---

## 7. 验证

* 收尾定向回归：**36 文件 / 356 例全绿**（含共享纯逻辑、双端 store/hook、桌面 Rail 与偏好组件、移动端 Rail 与首页/归档偏好）。
* `npm run typecheck` 全链 exit 0（node / web 含 `hooks-guard` / `check-reuse` / `arch-budget` / `contract-verify` / mobile / tests）。
* `npm run lint` 通过（91 ≤ 基线 105）；`interaction-state-guard` 与 `--selftest` 通过；`scope:check` 通过。
* 按契约 417 **未跑全量**。
* **待用户实测**：
  1. 桌面对话 A 展开待办/后台/队列等 Rail，切到 B 再回 A、重启后仍保持；B 各自独立。
  2. 手动收起队列后继续入队、清空后再入队都不自动展开；从未操作的新会话有队列时默认展开。
  3. 桌面拖宽右侧面板只影响当前对话，双击把手回全局默认；fork / 切引擎后新会话继承一次、之后独立。
  4. 桌面调整侧栏宽度/折叠、分组折叠、隐藏空组、Diff 布局、抽屉高度、网页调试过滤与书签栏，重挂载/重启后保持。
  5. 手机修改首页/归档分组与折叠，刷新后保持；切到另一 host 时组状态互不串，切回后恢复；首页展开阶梯刷新恢复，归档分页冷启动回默认。

---

## 8. 行为口诀

**「展开是用户的选择，不是业务状态的副产品：只有用户动手才落盘，看不见的时候只压有效值；跨端各记各的 host，旧 key 原样不动。」**
