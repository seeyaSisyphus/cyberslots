# 4.293 移动端会话家族排序全量宇宙同源与归档穿透（2026-10-01）

## 1. 背景与用户反馈

用户在移动端（`mobile/` PWA / 手机浏览器）使用会话列表时发现关键排序异常并附带截图反馈：
* **异常现象**：在进行中优先或按最近更新排序时，用户从二级对话切换引擎派生出三级对话，随后将二级对话归档；此后该对话族（一级根会话）的排序直接沉降到底部，即使三级对话刚刚发生过活动或正在进行中；
* **用户提问**：**「手机端筛选是进行中优先，我刚才从二级对话切引擎出三级对话然后把二级对话归档了，之后这个对话族的排序就掉下去了。不是应该按对话族的 max 更新时间去排序吗」**。

经研判，该问题属于**移动端会话家族时间戳推导与树形编排数据宇宙口径不一致引发的功能设计遗漏与跨端口径收口**。

---

## 2. 根因深度排查

### 2.1 桌面端设计机制（正确基准）
桌面端（`Sidebar.tsx`）在计算排序键时严格遵循契约 22（`会话展示时间与家族排序键解耦契约`）：
* 排序键必须按家族最大活动时间戳（自身或任意子孙的最大 `updatedAt`）冒泡定序；
* **家族宇宙必须取全量会话（`allSessions`）**（含已归档、临时分支等隐藏成员）；
* 桌面端 `computeFamilyTimestamps(allSessions)` 传入全量会话宇宙，因此即便二级会话已归档，祖先链依然完整连通，三级会话的最新活动能穿透二级归档节点顺利冒泡到一级根会话，整族稳居前列。

### 2.2 移动端的设计遗漏与口径分裂
移动端此前在修复 4.235（`移动端归档中间层会话树层级塌陷根治`）时，**仅在树形层级编排（`arrangeSessions`）时引入了包含已归档成员的全量宇宙（`treeUniverse = mergeSessionUniverse(sessions, archivedSessions)`）**，使得三级会话能够穿透已归档的二级会话挂靠回一级根会话；
但**遗漏了排序键计算函数（`sortSessions`）**：
1. `HomePage.tsx` 的 `sortSessions` 内部实现为：
   ```ts
   const familyTimes = computeFamilyTimestamps(arr); // arr 仅为当前活跃展示集 sessions
   ```
2. 当二级会话被归档后，它被剔除出了 `sessions` 展示集；
3. 三级会话在计算家族时间戳时，其 `parentId` 指向已归档的二级会话，但在 `sessions` 映射表中查找二级会话失败，**祖先链在二级节点硬性断裂**；
4. 三级会话的最新 `updatedAt` 无法向上冒泡传递给一级根会话，导致一级根会话的家族排序键直接退回自身较旧的 `updatedAt`（如 1 天前）；
5. 结果导致整个对话族在「进行中优先」（次级键为家族时间）或默认「最近更新」排序下，被错误判定为旧会话而大幅后移沉底。
6. `SearchSheet.tsx` 搜索抽屉在展示空搜索态的「最近活跃」列表时，同样存在仅传入展示集的缺陷。

---

## 3. 核心改造与全链路收口

### 3.1 排序函数下沉与全量宇宙参数支持（`mobile/src/components/sessionTree.tsx`）
将原本内嵌于 `HomePage.tsx` 的会话排序逻辑下沉至可单元测试的模块 `sessionTree.tsx`，并扩展 `universe` 参数（缺省兜底 `list`）：
```ts
export function sortSessions(
  list: SessionSummary[],
  key: SessionSortKey,
  dispatching: Record<string, boolean> = {},
  universe: SessionSummary[] = list,
): SessionSummary[] {
  const arr = [...list];
  // 家族时间戳必须基于全量宇宙推导（含已归档等隐藏成员）
  const familyTimes = computeFamilyTimestamps(universe);
  const recencyOf = (s: SessionSummary) => familyTimes.get(s.id) ?? s.updatedAt;
  ...
}
```

### 3.2 首页会话排序传入全量会话宇宙（`mobile/src/pages/HomePage.tsx`）
在 `HomePage.tsx` 中移除本地重复定义的 `sortSessions` / `statusRank` / `SessionSortKey`，在 `visible` 排序记忆计算中显式传入已装配好的 `treeUniverse`（`mergeSessionUniverse(sessions, archivedSessions)`）：
```ts
const visible = useMemo(
  () => sortSessions(sessions, sortKey, dispatching, treeUniverse),
  [sessions, sortKey, dispatching, treeUniverse],
);
```
当二级会话被归档后，`treeUniverse` 依然持有该二级会话元数据，三级会话的最新活动顺畅沿 `三级 -> 二级(归档) -> 一级` 祖先链完整冒泡，使一级根会话的家族排序键准确保持为三级会话的最新时间戳，对话族排序稳定置顶。

### 3.3 搜索抽屉最近活跃列表同构覆盖（`mobile/src/components/SearchSheet.tsx`）
在 `SearchSheet.tsx` 空搜索态展示「最近活跃对话」时，引入 `archivedSessions` 并通过 `mergeSessionUniverse` 构建全量宇宙计算家族时间戳，消除跨页面排序口径漂移。

### 3.4 研发规范沉淀
根目录 `AGENTS.md` 契约 22 纠正移动端推导宇宙口径，明确全端家族时间戳计算必须统一以全量宇宙（展示集 ∪ 归档集，经 `mergeSessionUniverse` 装配）为基准，严禁仅传过滤后的展示集导致中间层归档后深层子孙活动断链顶不起根行。

---

## 4. 验证结果

1. **针对性单元测试与反向可失败性断言**（`mobile/src/components/sessionTree.test.ts`）：
   * 测试用例 `sortSessions 配合全量宇宙：中间层归档后，深层子会话最新活动依然能冒泡顶起根会话` 验证：根会话 updatedAt=1000，中间子会话（已归档）updatedAt=2000，孙会话 updatedAt=9000；排序展示集仅含 `[rootA, forkC]`，传入全量宇宙时 `rootA` 成功以 `recency=9000` 排在其他独立会话之前；
   * 反向验证契约 203：若退回仅传展示集 `[rootA, forkC]`，断言即刻验证断链并将 `rootA` 错排到底部，自证测试具备真实拦截能力。
2. **全量回归套件**：
   * `mobile/src/components/sessionTree.test.ts` 8/8 项测试通过；
   * 全量 `npm test` 416 个测试套件 / 3507 项测试全部绿灯；
   * `mobile` 独立类型检查 `tsc --noEmit -p tsconfig.json` 0 错误；
   * 桌面 + 渲染端 `npm run typecheck`（Node + Web + hooks-guard + check-reuse）全部通过。

---

## 5. 2026-10-30 追加：「进行中优先」排序的家族状态冒泡（在跑/在等的子分支顶起整族）

### 5.1 报障与根因（功能设计遗漏：树形化时未同步排序键设计）
用户报障：手机端首页排序选「进行中优先」时，一个正在处理 worktree 合流冲突的子分支对话在跑/在等，其对话族却仍沉在空闲会话堆里。根因与 4.293 主线同源但缺了另一半：
* 会话列表 2026-09-05 树形化（`arrangeSessions`，提交 `5c1b6729`）后，**家族块的渲染位置完全由根行的排序梯队决定**，子分支自身的梯队对渲染位置无效；
* 而 `sortSessions` 的 `case 'status'` 自引入起（`a8ba6bcd`，2026-08-27）就只按 `statusRank(s.status)`（会话自身状态）定梯队——树形化之前扁平列表里「在跑的子分支自己就是一行、按自身 running 排到最前」的行为随之静默丢失；
* 家族时间冒泡（`computeFamilyTimestamps`）、赛马信号梯队接管（`raceSignals`）、后台任务同梯队（`bgRunning`）都是同形态的「行外活动顶起本行梯队」设计，唯独普通 running / awaiting 子分支这一入口漏了状态冒泡 → 「子分支在跑、根 idle」时整族沉到空闲堆。

### 5.2 改法（`mobile/src/components/sessionTree.tsx`）
* 新增 `bubbleFamilyRanks(universe, effRank)`：与 `computeFamilyTimestamps` 同构，沿 `parentId` 链把每个会话的**有效状态梯队**（`rankOf`：自身状态 + 派发在途 + 后台任务 `bgRunning` + 赛马信号，自身有明确状态时不越权）向祖先冒泡取**子树最优**；宇宙/防环/断链语义与家族时间戳一致（穿透归档中间层，共用同一份 `treeUniverse`）。
* `case 'status'` 改按家族梯队排序，次级键仍为家族时间：在跑/在等的子分支把根行（即整个家族块）顶进对应梯队。
* 边界纪律：**只向上冒泡**——空闲子孙不因「祖上在跑」被拉进进行中梯队（渲染上它仍嵌在根的家族块内）；**未读一律不冒泡**，卡片状态徽标 / 未读黄点等展示层仍恒用会话自身值；排序期内存推导、不落盘、不进协议投影；赛马信号「不越权」规则原样保留。
* **2026-11-15 演进**：`bubbleFamilyRanks` / `effectiveSessionRank` / `statusRank` 已上提至 `@shared/sessionFamily`（桌面侧栏接入「进行中优先」时抽取双端单源），移动端 `sessionTree.tsx` 改为直接引用共享实现；本节所述算法与边界纪律不变。

### 5.3 规范同步
* `docs/agents/architecture.md`「会话展示时间与家族排序键解耦契约」：原「『进行中/未读』排序键一律使用会话自身 status、严禁跨对话集聚合状态」表述修订——移动端「进行中优先」的状态梯队与家族时间戳同为排序期内存推导（`bubbleFamilyRanks`），未读仍恒自身、严禁聚合，仍严禁落盘与协议盖章 `familyStatus`。
* `docs/agents/session.md` 契约 183 扩充：「进行中优先」状态梯队同样必须基于同一全量宇宙家族冒泡。

### 5.4 验证
* `mobile/src/components/sessionTree.test.ts` 新增 3 例回归：①在跑子分支把整族顶到进行中梯队（含 `arrangeSessions` 渲染口径断言）；②`awaiting` 子孙穿透归档中间层顶起根行；③只向上冒泡（根 running 不把空闲子分支拉进进行中梯队）。既有赛马信号 4 例测试不受影响。
* 本会话环境无 shell：定向 `npx vitest run mobile/src/components/sessionTree.test.ts`、`npm run typecheck`、`npm run scope:check` 待执行；按契约 417 未跑全量。
* **待用户实测**：手机端首页 → 排序切「进行中优先」→ 当某对话族的 worktree 子分支在跑/等待决策（根会话自身空闲）时，整个对话族（含根卡）应排在空闲家族之前，与树形化之前的扁平列表行为对齐。

---

## 6. 2026-11-25 追加：排序键收敛为三项 + 列表与分组共用一份家族排序快照（契约 682）

### 6.1 背景与判据

用户提请「手机端首页排序和桌面做成一样的，默认进行中优先。规则与选项统一」（选项层收口见 [04-334](04-334-mobile-home-filter-sheet-redesign.md) 的 2026-11-25 小节）。算法层原本还有两处与桌面不同口径：

* 移动端排序键是 5 个（`updatedAt` / `updatedAtAsc` / `title` / `status` / `unread`），桌面只有 3 个（`status` / `updated` / `created`）；
* 项目/工作区分组只在 `sortKey === 'title'` 时重排，`status` / 更新时间口径下继承「组的首次出现顺序」，在跑/在等的组不会像桌面那样顶到前排；同时列表与分组各自推导家族键（分组另起一份 `Math.min/max` 口径）。

属**双端排序口径同源收口**（同一套家族排行榜，两台端各自维护了排序键表与分组次序规则）。

### 6.2 改法（`mobile/src/components/sessionTree.tsx` / `mobile/src/pages/homeHelpers.ts`）

* `SessionSortKey` 收敛为 `'status' | 'updated' | 'created'`；新增 `computeSessionSortData(universe, dispatching, raceSignals, bgRunning, derivedSignals)` 返回 `{ familyTimes, familyRanks, rankOf }` 快照，`sortSessionsWithData(list, key, data)` 只负责比较，`sortSessions(...)` 退化为「算一次快照 + 排一次」的薄封装；`HomePage` 用 `useMemo` 算一份 `sortData`，列表排序与 `groupSessions` 共用。
* **三个排序键的同源规则**：`status` = 家族梯队升序 → 家族时间降序（排序键与桌面同为 `familyRank → familyTime`，不再叠自身 `updatedAt` 次级）；`updated` = 家族时间降序 → 自身 `updatedAt` 降序；`created` = 会话自身 `createdAt ?? updatedAt` 降序，**不做家族冒泡**（与桌面侧栏一致，避免「旧会话带新子代」在创建时间口径里被顶上去）。
* **归档节点梯队**：`rankOf` 对 `archivedAt != null` 的节点恒返 `SESSION_STATUS_RANK.idle`，但仍留在 `universe` 中 —— 已归档子孙上的残留 `error / running / awaiting` 不得把活着的根抬进在途梯队，而未归档的活跃后代仍可沿 `parentId` 链穿透归档中间层冒泡（与契约 183 的全量宇宙同源要求一致）。
* **分组同口径**：`groupSessions(sorted, workspaces, sortKey, chatLabel, emptyUniverse, sortData)` 用同一份快照算「组内最小家族梯队」与「组内最大家族时间」：`status` 按 `(minRank 升序, maxRecency 降序)`、`updated` 按 `maxRecency 降序`、`created` 沿用已按创建时间排好的首次出现顺序；空组仍追加在末尾。

### 6.3 验证

* `mobile/src/components/sessionTree.test.ts`：新增「创建时间按自身 `createdAt` 降序、不受子代/赛马冒泡影响」与「归档残态不抬升活根、未归档活跃后代仍可穿透」两例；既有「进行中优先 / 更新时间 / 赛马信号 / 后台任务 / 只向上冒泡」用例改为新排序键并全绿。
* `mobile/src/pages/homeHelpers.test.ts`（新增文件）：分组四例 —— `status` 最小梯队 + 最大时间、归档残态不抬升分组、`updated` 忽略梯队只按时间且空组置尾、`created` 只按自身创建时间。
* 定向 `npx vitest run mobile/src/components/sessionTree.test.ts mobile/src/components/HomeFilterSheet.test.tsx mobile/src/pages/homeHelpers.test.ts mobile/src/pages/HomePage.raceSort.test.tsx test/i18nParity.test.ts` → **5 文件 / 49 例全绿**；全套定向 25 文件 / 186 例全绿；`typecheck:mobile` / `typecheck:tests` 与 `hooks-guard` / `ui-guard` / `check-reuse` / `oxlint` 通过。按契约 417 **未跑全量**。
* **待用户实测**：手机端首页默认态为「进行中优先」，在跑/待审批的会话及其所属项目组排在空闲家族之前；切「创建时间」时旧会话即使子代刚活动过也不会被顶上来。

---


> [← 返回功能列表总指引](../index.md)
