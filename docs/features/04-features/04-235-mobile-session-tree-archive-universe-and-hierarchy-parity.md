# 4.235 移动端归档中间层会话树层级塌陷根治 · 会话全量宇宙装配与归档投影乐观对齐（2026-09-17）

## 1. 背景与用户反馈

用户在移动端（`mobile/` PWA / 手机浏览器）使用会话树形血统功能时发现关键层级显示异常并明确提出反馈：
* **异常现象**：在包含多级父子继承关系的会话拓扑中（例如：一级主会话 → 二级子会话 → 三级孙会话），当用户将中间层（二级子会话）归档之后，下方的三级孙会话没有像预期那样挂靠到一级主会话下，而是失去了所有层级缩进和分支导轨，直接被平铺提升为了一级根会话（Root Session，depth 0）；
* **用户反馈**：用户实测指出**「归档中间层会话后，下面的子会话没有层级了」**；同时在执行归档操作的瞬间，由于状态更新时差，界面容易发生单帧或瞬时的层级跳动。

经研判，该问题属于**移动端会话树形层级编排数据范围与会话状态投影机制的功能设计遗漏与跨端一致性收口**。

---

## 2. 根因深度排查

### 2.1 桌面端设计机制（正确基准）
桌面端会话侧栏（`Sidebar.tsx`）在调用 `Sidebar.arrange(sessions, allSessions)` 时：
* `sessions` 传入的是当前经过筛选、可供渲染的活跃会话展示集；
* `allSessions` 传入的则是**包含全量会话（包含已归档会话、sidechat 临时分支、赛马角色会话等）的完整宇宙**。
当二级子会话被归档时，三级孙会话在其 `parentId` 链上向上查找：
1. 三级在 `allSessions` 中依然能顺藤摸瓜找到其直接父级（已归档的二级会话）；
2. 发现二级会话不在当前展示集 `sessions` 中（已被归档过滤），于是继续沿着二级会话的 `parentId` 向上回溯到一级主会话；
3. 一级主会话存在于当前展示集 `sessions` 中，于是三级孙会话被精准挂靠到该「最近存活祖先」（一级主会话）下，以 `depth = 1` 缩进和分支导轨正常展示，层级关系完好无损。

### 2.2 移动端的设计遗漏与缺陷
与桌面端同进程持有全量会话不同，移动端数据流存在两处硬性设计遗漏：
1. **远程数据源天然隔离**：主进程服务端的 `session.list` RPC 接口在下发移动端前，已严格通过 `isRemoteVisible` 白名单对会话进行了安全过滤，**已归档会话在宿主端已被整体剔除**；移动端的已归档会话是由独立的 `session.listArchived` RPC 单独拉取并维护在 `remoteStore.archivedSessions` 中。
2. **编排层仅传入活跃展示集，祖先链在中间层硬性断裂**：移动端 `HomePage.tsx` 与 `SessionPickerSheet.tsx` 此前在调用 `arrangeSessions(sessions, allSessions)` 时，三处调用全部写成了 `allSessions={sessions}`。一旦中间层（二级会话）被归档，它在移动端内存里的 `allSessions` 中彻底消失。三级孙会话在解析 `parentId` 链时瞬间断链，找不到任何可识别的祖先，只能触发安全降级逻辑，被兜底认定为根会话（depth 0，无缩进、无导轨）进行展示。
3. **归档状态机未做乐观投影同步**：`remoteStore.archiveSession` 在触发归档动作时，仅乐观地从 `sessions` 数组中移除了目标会话，**未将其即时补充进 `archivedSessions` 数组**。即使移动端在逻辑上能够读取归档集，在归档操作发起到服务端全量刷新完成的网络往返空窗期内，被归档的中间层会话处于“两边都不在”的瞬态盲区，导致界面在操作瞬间发生层级塌陷闪烁。

---

## 3. 核心改造与全链路收口

### 3.1 全量会话宇宙装配器 `mergeSessionUniverse`（`mobile/src/components/sessionTree.tsx`）
在 `sessionTree.tsx` 中封装并导出了会话全量宇宙装配纯函数，统一两端语义：
```ts
/**
 * 装配用于树形层级计算的「全量会话宇宙」。
 *
 * 手机端 session.list 在主机侧已按 isRemoteVisible 过滤掉归档会话，
 * 但 arrangeSessions 需要借已归档的父级向上回溯其祖先，
 * 否则归档中间层后子会话会因「找不到存活祖先」被错误提升为一级 root。
 *
 * 这里把当前展示集（sessions）与隐藏集（如 archivedSessions）合并，
 * 同 id 以展示集优先，供 arrangeSessions 作全量宇宙穿透。
 */
export function mergeSessionUniverse(
  sessions: readonly SessionSummary[] | null | undefined,
  hidden: readonly SessionSummary[] | null | undefined = [],
): SessionSummary[] {
  const out: SessionSummary[] = Array.isArray(sessions) ? [...sessions] : [];
  const known = new Set(out.map((s) => s.id));
  for (const s of Array.isArray(hidden) ? hidden : []) {
    if (!known.has(s.id)) {
      out.push(s);
      known.add(s.id);
    }
  }
  return out;
}
```
* **合并去重**：以展示集 `sessions` 为基准，遍历 `hidden`（`archivedSessions`），未登记的会话追加至末尾，同一会话 ID 永远以活跃展示集的数据优先；
* **极端容错**：对两端传入的数据进行严格的 `Array.isArray` 防御校验，非数组、null 或 undefined 自动兜底空数组，杜绝因脏数据导致运行时崩溃；
* **契约更新**：在 `arrangeSessions` 的 JSDoc 注释中强制明确契约规范：`allSessions 必须是「全量宇宙」（含归档等隐藏成员，经 mergeSessionUniverse 装配）：只传展示集会让上溯在归档父级处断链，子会话被错误提升为一级 root（层级塌陷）`。

### 3.2 首页会话树全链路接入 `treeUniverse`（`mobile/src/pages/HomePage.tsx`）
在 `HomePage.tsx` 中订阅 `remoteStore` 的 `archivedSessions`，并构建受控的 `treeUniverse`：
```tsx
const archivedSessions = useRemoteStore((s) => s.archivedSessions);

// 树形编排全量宇宙：必须包含已归档等非活跃会话，以供 arrangeSessions 沿着 parentId
// 链上溯 —— 中间层归档后其子会话要挂到最近存活祖先下，严禁提升为一级 root。
const treeUniverse = useMemo(
  () => mergeSessionUniverse(sessions, archivedSessions),
  [sessions, archivedSessions],
);
```
将首页全部 3 处会话树编排的 `allSessions` 统一由 `sessions` 升级为 `treeUniverse`：
1. **置顶分组（`pinnedSessions`）**：`allSessions={treeUniverse}`；
2. **项目分组（`projectGroup.sessions`）**：`allSessions={treeUniverse}`；
3. **普通平铺列表（`regularSessions` / `filtered`）**：`allSessions={treeUniverse}`。

### 3.3 定时任务会话选择抽屉同构收口（`mobile/src/components/cron/SessionPickerSheet.tsx`）
定时任务选择绑定会话抽屉（`SessionPickerSheet`）同样支持树形折叠与层级导轨。同步订阅 `archivedSessions` 并接入 `treeUniverse`：
```tsx
const archivedSessions = useRemoteStore((s) => s.archivedSessions);
const treeUniverse = useMemo(
  () => mergeSessionUniverse(sessions, archivedSessions),
  [sessions, archivedSessions],
);
```
彻底根除在定时任务弹窗中因上级会话已归档或被筛选隐藏导致子分支失真塌陷的问题。

### 3.4 归档投影乐观对齐与自愈对账（`mobile/src/store/remoteStore.ts`）
在 `remoteStore.archiveSession` 执行归档动作时，建立乐观投影与自愈机制：
```ts
set({ sessions: prevSessions.filter((s) => s.id !== sessionId) });
// 归档投影同步（全量宇宙 = sessions ∪ archivedSessions）：首页 / 会话选择器的
// 树形编排要沿 parentId 链穿过归档父级、把子会话挂到最近存活祖先下；只移除
// 展示项会让归档瞬间子会话被提升为一级 root（层级塌陷）。
const prevArchived = Array.isArray(get().archivedSessions) ? get().archivedSessions : [];
set({ archivedSessions: [target, ...prevArchived.filter((s) => s.id !== sessionId)] });
try {
  await client.call('session.setArchived', { sessionId, archived: true });
} catch (err) {
  // 失败自愈：回滚活跃列表，并刷新归档列表对账
  set({ sessions: prevSessions });
  void get().refreshArchivedSessions();
  throw err;
}
```
* **归档瞬间乐观插入**：将目标会话 `target` 同步插入 `archivedSessions` 头部，使得 `treeUniverse` 在同一渲染帧内保持完整无缝，归档瞬间层级结构零抖动；
* **撤销归档即时回滚**：用户在 Toast 提示中点击「撤销归档」时，同步从 `archivedSessions` 中移除该会话，并加回 `sessions`；
* **失败对账安全网**：若网络 RPC 失败，除了回滚 `sessions` 外，主动触发 `refreshArchivedSessions` 与服务端拉账对齐，绝不残留幽灵归档。

---

## 4. 研发与设计契约固化（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】沉淀第 183 条强制契约：
* **移动端会话树全量宇宙装配与归档穿透挂靠契约（强制）**：移动端会话树（`sessionTree.tsx` / `HomePage.tsx` / `SessionPickerSheet.tsx`）进行层级编排时，`allSessions` 必须装配全量宇宙（展示集 ∪ 归档集，经 `mergeSessionUniverse` 去重装配，非数组安全防御），严禁仅传过滤后的活跃展示集（`sessions`）；确保中间层会话被归档后，其子会话能沿 `parentId` 链上溯穿透归档父级并精准挂靠到最近存活祖先（保留缩进与分支导轨），严禁因祖先链断裂被错误提升为一级 root；会话归档操作（`archiveSession`）必须乐观同步并入 `archivedSessions`，并在撤销或失败时原子对账，杜绝归档瞬间树形层级塌陷。

---

## 5. 自动化测试与全量验证

### 5.1 单元测试套件覆盖
1. **`mobile/src/components/sessionTree.test.ts`**：
   * 验证 `mergeSessionUniverse` 合并逻辑：正确合并展示集与隐藏集、去重时展示集优先、非数组脏数据安全兜底；
   * 构造归档中间层对照组用例：构建 `L1 → L2 → L3` 三级拓扑，当 L2 归档且 `allSessions` 误传为活跃集时，断言 L3 错误降级为 `depth = 0`；当 `allSessions` 传入 `mergeSessionUniverse(visible, [L2])` 时，断言 L3 正确跨过 L2 挂靠到 L1，保持 `depth = 1`。
2. **`mobile/src/pages/HomePage.archiveHierarchy.test.tsx`**（新增端到端组件级测试）：
   * 完整模拟首页 `L1 → L2 → L3` 拓扑渲染；
   * 模拟用户对 L2 执行归档操作，断言 L2 卡片从活跃流中移除；
   * 断言 L3 依然保持带有 `pl-[18px]` 缩进的容器包裹，其下方的 `BranchRail` 导轨组件正常挂载渲染；
   * 断言 `archivedSessions` 中已即时包含 L2，全量宇宙与归档状态机强一致。

### 5.2 反向验证（故障注入）
* 临时将 `HomePage.tsx` 中 `allSessions={treeUniverse}` 还原为 `allSessions={sessions}`，`HomePage.archiveHierarchy.test.tsx` 立即红灯报错（L3 缩进丢失、断言失败）；
* 临时注释掉 `remoteStore.ts` 中对 `archivedSessions` 的乐观更新，测试即刻捕获归档瞬间宇宙缺失断言失败；证明测试套件真实有效，具备强回归防护能力。

### 5.3 编译与全量校验
* `npx vitest run mobile/src/components/sessionTree.test.ts mobile/src/pages/HomePage.archiveHierarchy.test.tsx` 100% 绿灯 PASS；
* 根目录 `npm run typecheck`（Node + Web 双配置 + AST 静态 hooks-guard）零错误全量通过。

---

> [← 返回功能列表总指引](../index.md)
