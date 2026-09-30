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

> [← 返回功能列表总指引](../index.md)
