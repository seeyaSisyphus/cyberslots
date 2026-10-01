# 4.294 移动端归档会话绑定自动任务可见性与暂停态同构（2026-10-01）

## 1. 背景与用户反馈

用户在移动端（`mobile/` PWA / 手机浏览器）打开自动任务抽屉（`CronSheet`）时反馈并附带截图：
* **异常现象**：用户在桌面端为会话配置了自动任务并执行完毕，之后将相关会话归档；此时桌面端 `ScheduledView` 依然正常展示任务卡片（开关置灰并标明已归档暂停），但手机端打开自动任务面板却显示「暂无自动任务 · 新建后由桌面在指定时间自动执行」空状态。
* **用户提问**：**「手机端自动任务执行完成怎么不显示了，桌面端是有的」**。

经对账排查与源码核验，该问题属于**手机端数据投影过滤与桌面端可见性口径不一致、叠加移动端缺少归档暂停态呈现引发的功能设计遗漏与双端行为收口对齐**。

---

## 2. 根因深度排查

### 2.1 桌面端设计机制（正确基准）
桌面端（`src/renderer/src/components/ScheduledView.tsx`）展示定时任务时：
1. 任务可见性 `visibleTasks` 在全局视角展示全量 `tasks`；
2. 计算 `archivedBound = targets.length > 0 && targets.every((id) => sessions.find((m) => m.id === id)?.archived)`；
3. 当绑定的会话全部已归档时，任务在列表中**照常展示**：卡片呈现 `bg-bg-panel opacity-70` 停用样式，启停开关禁用（提示 `cronArchivedPaused`：「已归档会话的自动任务已暂停调度，请先还原归档」），立即运行按钮禁用；用户仍可正常查看任务名称、触发计划、运行记录（`cronRuns`）与详情，以及进行编辑或删除。

### 2.2 移动端投影层的设计遗漏与口径分裂
在主进程远程控制数据投影层（`src/main/remote/settingsProjection.ts` 的 `toRemoteCronTask`）中：
1. 原实现判定：
   ```ts
   const bound = [...new Set([t.sessionId, ...(t.sessionIds ?? [])].filter(Boolean))];
   if (bound.length > 0) {
     const anyVisible = bound.some((id) => {
       const meta = metas.find((m) => m.id === id);
       return !!meta && isRemoteVisible(meta);
     });
     if (!anyVisible) return undefined;
   }
   ```
2. 注释声称「绑定会话全部不可见（archived/sidechat/race/已删）的任务才过滤掉……与桌面可见性口径一致」；
3. 但 `isRemoteVisible(meta)` 的定义是 `!m.archived && !m.sidechat && !m.raceId`。**当用户归档了绑定的会话时，`meta.archived` 变为 `true`，导致 `isRemoteVisible` 返回 `false`**；
4. 结果 `anyVisible` 为 `false`，`toRemoteCronTask` 直接返回 `undefined`，将该任务从下发给手机端的列表（`cron.list` / `cron.updated`）中**整条过滤剔除**；
5. 手机端 `remoteStore.crons` 因此为空数组，页面渲染「暂无自动任务」空状态。

### 2.3 移动端卡片与保存链路的连带缺陷
1. **移动端卡片缺少归档暂停态**：`mobile/src/components/CronSheet.tsx` 原先仅依据 `task.enabled` 切换样式，未消费 `pausedByArchive`，没有对齐桌面端的禁用开关、Toast 提示与常驻警告条；
2. **`cron.save` 覆写丢失标记**：手机端编辑保存任务走 `cron.save` RPC，由前端参数白名单重建对象并调用 `CronService.upsert`；由于移动端请求对象中不含 `pausedByArchive`，原 `upsert` 直接全量展开 `normalized`，导致已归档任务经手机端编辑后丢失 `pausedByArchive: true` 标记，后续还原会话时无法自动恢复调度。

---

## 3. 核心改造与全链路收口

### 3.1 投影层可见性判据对齐（`src/main/remote/settingsProjection.ts`）
调整 `toRemoteCronTask` 过滤门槛：
* 只有当任务绑定的所有会话均为**内部隐藏会话（`sidechat` 临时分支或 `raceId` 赛马内部角色）**时才过滤掉；
* 普通会话（即使已归档 `meta.archived` 或已被删除 `!meta`）绑定的任务**严格保留并投影**，真正与桌面端可见性口径一致；
* 在投影对象 `RemoteCronTask` 中完整透传 `pausedByArchive: t.pausedByArchive` 标记。

### 3.2 共享协议类型对齐（`src/shared/remote.ts` + `mobile/src/rpc/protocol.ts`）
在 `RemoteCronTask` 接口中显式增加 `pausedByArchive?: boolean`，为跨端状态同构提供类型保障。

### 3.3 移动端任务卡片归档暂停态呈现（`mobile/src/components/CronSheet.tsx`）
对齐桌面端 `ScheduledView` 体验：
1. 判定 `archivedBound = task.pausedByArchive || (targets.length > 0 && targets.every((id) => archivedSessions.some((a) => a.id === id)))`；
2. 开关在 `archivedBound` 时禁用（`opacity-50 cursor-not-allowed`），点击触发 Toast 提示 `t('cronArchivedPaused')`；
3. 立即运行按钮（Play）在 `archivedBound` 时置灰禁用；
4. 卡片首部操作区下方新增黄色提示文案 `text-[11px] text-warn`：「已归档会话的自动任务已暂停调度，请先还原归档」；
5. 列表正常展示任务，运行记录与详情弹窗完整可达，编辑与删除功能不受影响。

### 3.4 任务保存时归档暂停标记继承（`src/main/cron/CronService.ts`）
在 `CronService.upsert` 中增加对 `pausedByArchive` 的防御继承：
```ts
pausedByArchive:
  'pausedByArchive' in task
    ? task.pausedByArchive
    : prev?.pausedByArchive,
```
确保移动端白名单重建对象在保存时不会意外抹掉既有的归档暂停标记；而在 `migrateToSession` 显式清除时（显式传入 `pausedByArchive: undefined`）能够精准置空。

---

## 4. 研发规范沉淀

更新根目录 `AGENTS.md` 契约 29（`定时任务跨端归档联动与全端变更响应自愈契约`）：
> 桌面 ScheduledView 保持展示归档暂停任务（置灰+说明），RPC 投影（toRemoteCronTask）严禁将绑定会话全归档的任务当成不可见会话过滤抛弃（仅过滤纯内部 sidechat/race 会话），必须透传 `pausedByArchive` 标记；移动端 CronSheet 卡片同构呈现归档暂停态（开关置灰带 Toast 提示、立即运行禁用、卡内黄色提示行），且 `CronService.upsert` 在局部更新缺少该字段时必须继承既有标记，杜绝编辑保存导致归档暂停标记丢失。

---

## 5. 验证结果

1. **投影层单测（`src/main/remote/settingsProjection.cron.test.ts`）**：
   - 覆盖 8 类场景：未绑定会话放行、活跃会话放行、已归档会话放行并透传 `pausedByArchive`、已删除会话放行、sidechat/race 内部会话过滤、混合绑定只要有普通会话即放行等，8/8 项测试全部通过。
2. **CronService 标记继承测试（`src/main/cron/CronService.pausedByArchive.test.ts`）**：
   - 验证归档暂停 → 移动端编辑保存（缺省字段）→ `pausedByArchive` 标记完好保留 → 还原归档自动恢复调度全链路；验证 `migrateToSession` 迁入活跃会话显式清除标记；3/3 项测试全部通过。
3. **移动端组件测试（`mobile/src/components/CronSheet.*.test.tsx`）**：
   - 全部 9 项既有测试 100% 绿灯。
4. **全量静态检查**：
   - `npm run typecheck`（Node + Web + hooks-guard + check-reuse）0 错误；
   - `mobile/tsconfig.json`（`tsc --noEmit`）0 错误。

---

> [← 返回功能列表总指引](../index.md)
