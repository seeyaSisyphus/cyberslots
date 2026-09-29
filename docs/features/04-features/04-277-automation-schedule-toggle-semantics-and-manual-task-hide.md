# 4.277 自动任务启停开关语义收敛为自动调度与纯手动任务无触发计划隐藏（双端同源判据 cronTaskHasNoSchedule · 纯手动任务隐藏无意义启停开关改 CalendarOff 静态标记与常驻小字 · 开关文案正名为「自动调度」· 对话内去向行条与卡片去已停用误灰化）

## 1. 用户诉求与设计根因

用户附实拍截图提问：「自动任务的开启关闭是什么用途，为何我关闭了还能手动执行」。
截图中显示了 `doc` 与 `doc-and-commit` 两个自动任务，两行右侧均清晰标明「手动」类型徽标，但左侧分别呈现一开一关的启停 Toggle 开关。用户关闭了其中一个任务的开关后，发现点击右侧的「立即运行」按钮该任务仍然能正常执行，产生强烈的困惑。

### 根因分析：开关语义是「自动调度」而非「任务总闸」，纯手动任务无触发计划导致开关沦为空操作

1. **底层调度与执行机制分流**：
   - 自动任务的 `enabled` 启停开关底层仅在主进程 `CronService.ts:480` 的 `tick()` 每分钟轮询时被消费：
     ```ts
     for (const task of this.tasks) {
       if (!task.enabled || this.running.has(task.id)) continue;
     ```
     其控制对象纯粹是**「到点按计划自动触发」**。
   - 而点击「立即运行」走的是独立的 `runNow()` 执行路径（`CronService.ts:462`、桌面 IPC `cronRunNow`、手机端 RPC `cron.trigger` 同源）：
     ```ts
     runNow(id: string, onlySessionIds?: string[]): void {
       const task = this.tasks.find((t) => t.id === id);
       if (!task) throw new Error(`unknown cron task: ${id}`);
       if (this.allBoundArchived(task)) { ... }
       void this.run(task, { manual: true, onlySessionIds });
     }
     ```
     该路径仅校验绑定会话是否全归档，**根本不检查 `enabled` 开关**。
2. **纯手动任务设计收口遗漏**：
   - 系统支持「纯手动批量任务」（无 cron 表达式、无 onceAt 绝对时刻，仅作为一组预置 Prompt、附件与会话目标的执行模板），主进程 `tick()` 对其本来就直接跳过（`if (!this.effectiveCrons(task).filter(Boolean).length) continue;`）。
   - 早期设计将启停 Toggle 开关机械地作为所有任务行的固定左侧控件，**遗漏了对无计划纯手动任务的适用面分流**。对于纯手动任务，开关开着不会自动触发，开关关了也不会阻止手动执行，开关开合对任务调度行为完全为「零影响」。
3. **文案误导与次生视觉缺陷**：
   - 开关旧 Tooltip 笼统标注为「点击停用 / 点击启用」，极易被用户误读为整项任务的「总闸」（认为关闭后连手动执行也会被阻断）；
   - 关闭开关后，行容器被无脑施加 `opacity-70` / `0.6` 灰化，对话内去向行条（`CronRail`）甚至会将其标注为「已停用」，导致「标着手动却显已停用、关了却还能点运行」的认知割裂。

**判据：功能设计遗漏 / 交互认知收口** —— 启停开关未按有无触发计划进行控制面分流，导致用户产生「总闸无效」的心理模型落差。

---

## 2. 核心决策与落地方案

经向用户解释原理并提供方案评估后，按用户拍板决策执行**改文案 + 手动任务隐藏开关**：

### ① 双端同源判据（`cronTaskHasNoSchedule` 下沉 `@shared/cronFmt.ts`）

在 `@shared/cronFmt.ts` 沉淀单一真源纯函数，供双端渲染层共同消费：
```ts
export function cronTaskHasNoSchedule(task: { onceAt?: number | null; crons?: string[]; cron?: string }): boolean {
  if (task.onceAt != null) return false;
  const crons = task.crons?.length ? task.crons : [task.cron ?? ''];
  return !crons.some((c) => c.trim());
}
```
与主进程 `CronService.tick()` 中 `effectiveCrons(...).filter(Boolean).length === 0` 判定口径绝对等价，兼顾空数组、纯空白串以及旧数据单 `cron` 字段兼容。

### ② 桌面端隐藏无计划开关与文案正名（`ScheduledView.tsx`）

- 对 `cronTaskHasNoSchedule(task)` 为真的纯手动任务：
  - **彻底隐藏左侧 Toggle 按钮**，替换为静态 `CalendarOff` 图标占位胶囊（`flex h-4 w-7 rounded-full bg-bg-active text-ink-faint`）；
  - 悬停 `<Tip>` 明确提示 `cronNoScheduleHint`（「无触发计划：仅『立即运行』手动触发，没有可启停的自动调度」；绑定会话全归档时优先提示先还原归档）；
  - 行容器背景与透明度判定接入 `task.enabled || noSchedule`，纯手动任务不再因无意义的 `enabled: false` 误显示为灰化禁用态；
- 对有计划任务（周期或一次性）：
  - 保留 Toggle 开关，但 `<Tip>` 文案精准正名为：
    - `cronToggleOff`: "关闭自动调度（仍可手动立即运行）" / "Turn off auto-scheduling (manual Run now still works)"
    - `cronToggleOn`: "开启自动调度（到点自动触发）" / "Turn on auto-scheduling (fires on schedule)"
  - 从文案上清晰锚定「自动调度」专属职责，彻底破除「总闸」误解。

### ③ 移动端同构隐藏与常驻小字提示（`CronSheet.tsx`）

- 任务行开关位对纯手动任务同样替换为静态 `CalendarOff` 圆角胶囊；
- 移动端缺乏鼠标 hover 机制，在次行（与归档暂停提示同款位置）以常驻小字直出 `cronNoScheduleHint`，向触屏用户直观明示行为；
- 任务卡背景与透明度同步接入 `task.enabled || isManual`，消除非预期灰化。

### ④ 对话内去向行条与首页卡片状态修正（`CronRail.tsx` / `CronCard.tsx`）

- 桌面与移动端 `CronRail.tsx`：无计划任务不再因 `enabled: false` 误挂载 `cronRailDisabled`（「已停用」）徽标，状态点保持正常金色，徽标与排期说明文本统一呈现「手动」；
- 移动端首页 `CronCard.tsx`：卡片容器透明度接入 `task.enabled || cronTaskHasNoSchedule(task)`，消除无计划任务被误置半透明 `opacity: 0.6` 的破损感。

### ⑤ 国际化四处齐备与 Parity 校验

- 桌面 `src/renderer/src/i18n/domains/scheduled.ts` 与移动端 `mobile/src/i18n/zh.ts`、`en.ts`、`types.ts` 同步补齐 `cronNoScheduleHint`、`cronToggleOff`、`cronToggleOn`，严格符合契约 206；
- 经 `test/i18nParity.test.ts` 占位符对账与端内一致性严格校验。

---

## 3. 研发规范沉淀

沉淀至根目录 `AGENTS.md` 契约 253：
- **自动任务启停开关语义收敛为自动调度与纯手动任务无计划隐藏契约（强制）**：自动任务（Cron）的 `enabled` 启停开关底层仅由 `tick()` 消费，语义恒为「到点自动调度」（决定按计划触发是否生效），「立即运行」（`runNow`）走独立执行路径且始终允许手动运行（绑定会话全归档除外）；对无 cron 计划且无 onceAt 绝对时刻的纯手动任务（`cronTaskHasNoSchedule(task)` 为单一真源），主进程 tick 永不命中，启停开关无任何实际控制对象，双端 UI 必须**隐藏开关**改以静态 `CalendarOff` 图标占位并常驻说明「无触发计划：仅『立即运行』手动触发，没有可启停的自动调度」，卡片严禁因 `enabled: false` 误灰化；有计划任务开关文案必须正名为「自动调度（关闭仍可手动立即运行 / 开启到点自动触发）」；对话内去向行条（`CronRail`）与手机卡片对无计划任务严禁误标「已停用」，统一呈现「手动」。

---

## 4. 验证与测试

1. **针对性单元测试（双端 + 共享层全量覆盖）**：
   - `src/renderer/src/components/cron/cronFmt.test.ts`：新增 `cronTaskHasNoSchedule` 判据 5 项边界单测（空 crons、空白串、旧数据单 cron 回落、任一有效时间点、一次性任务）；
   - `src/renderer/src/components/ScheduledView.lastRun.test.tsx`：新增桌面端纯手动任务隐藏 Toggle 开关改静态标记断言 + 有计划任务开关 aria-label 文案断言；
   - `mobile/src/components/CronSheet.lastRun.test.tsx`：新增移动端纯手动任务隐藏 Toggle 开关改静态标记与常驻小字断言 + 有计划任务开关文案断言；
   - `test/i18nParity.test.ts`：双端词典占位符对账与端内一致性校验 6/6 PASS。
2. **契约 203 可失败性反例自检**：
   - 故意将判据改恒 false / 恒 true，或改坏组件中的开关隐藏条件，对应测试精准报错；恢复后 100% 确定性复绿。
3. **回归测试套件全绿**：
   - 自动任务与 Cron 相关的 12 个测试文件 / 92 项测试全部通过；
   - `npm run typecheck`（web / mobile / node）三配置零错误；
   - `scripts/check-reuse.mjs` OK、`scripts/ui-guard.mjs` OK、`scripts/hooks-guard.mjs` OK。
