# 4.347 桌面 TopRails 五槽同轴网格与行壳插槽原语（左类别图标 / 右折叠箭头 / 指标列单一垂线 / 隐藏槽恒留），双端类别 chip 去死灰底

> 对应源码：`src/renderer/src/components/railLayout.ts`、`railRow.tsx`（新增）、`PlanWidget.tsx`、`ChangesBar.tsx`、`BackgroundRail.tsx`、`ShadowGitRail.tsx`、`TowerRail.tsx`、`WorkflowRail.tsx`、`ContextOverflowRail.tsx`、`CronRail.tsx`、`WorktreeMergeBar.tsx`、`Composer.tsx`（QueuePanel / GoalBar）、`race/RaceStatusPill.tsx`、`src/renderer/src/test-utils/railAlignment.ts`、`test/conformance/rails.conformance.test.ts`、`mobile/src/components/RailRow.tsx`、`mobile/src/components/BackgroundRailPill.tsx`、`mobile/src/components/RaceStatusPill.tsx`

---

### 一、用户诉求与设计根因分析

用户在桌面端连续提出三轮像素级诉求，最终收敛为一次结构性收口：

1. **“rail 右侧，后台任务的箭头和待办、文件变更数字的最右侧对齐了吗”** —— 实拍截图（1440×495）逐像素测量：待办 `0/7` 与变更 `+1197 −3` 的最右墨迹都在同一列，而后台任务的 `^` 内缩 5px、子代理的 `›` 内缩 7px（Lucide `viewBox="0 0 24 24"` 在 12px 渲染下的固有留白）。
2. **“现在有些展开箭头在左，有些在右？怎么设计呢？”** —— 同一条行条栈里并存三种范式：待办/变更「左箭头 + 右纯数据」、后台任务/塔/影子 git「左箭头 + 左类别图标 + 右数据」（双前导）、等待发送/定时任务「左图标 + 右箭头」。
3. **“后台任务子代理的 tag 是灰色的，看着还以为是子代理执行结束了”** —— 类别 chip 用了 `rounded-full bg-bg-active + text-ink-faint`，在 UI 语义里正是 Disabled / Completed 的中性死灰底。

**判据：功能设计遗漏与排版几何规范收口**（非纯代码 bug）。

根因不是「少写一个 pl-5」，而是**对齐被当成元素属性来守**：行条壳（内边距 + 行首图标签 + 折叠箭头 + 右侧隐藏槽）在 12 个桌面行条里各抄一遍，于是横向几何自发分裂成：

- **左轴 5 套口径**：32（无图标）/ 36 / 52（箭头后又塞类别图标）/ 56 / 58（赛马双 lead）——叠在一起逐行锯齿；
- **右缘 2 套边距**：可隐藏行条 `pr-8`(32)，不可隐藏行条（等待发送 / 定时任务 / 合流 / Goal / 赛马）`px-3`(12)，右缘跨行条外凸 20px；
- **箭头 3 种位置**：行首、行尾、以及「行尾但不在同一个槽里」。

散文契约（契约 256）只能靠逐条断言绝对值来守，而绝对值本身就有五套 —— 那种断言只能证明「今天这几个数字还相等」，挡不住下一个人给新行条写第六套。用户因此提出第四点要求：**“从架构设计上要考虑如何通过架构设计，让 rail 区建立规范，以后就算 AI 开发忘了也不会出问题”**。

---

### 二、落地细节

#### 1. 唯一网格：五槽同轴（`railLayout.ts`，契约 542）

```
|--12--|--16--|-8-|<------ 弹性主内容 ------>|--指标列--|-8-|--16--|--32--|
  pl-3  ①类别图标 gap  ②标题首字恒 X=36        ③指标     gap ④尾标  ⑤隐藏槽
```

- **① 行首恒为唯一 16px 类别图标槽**：待办 `ListTodo`、变更 `FileDiff`、后台 `Activity`、工作流 `∞`、塔 `TowerGlyph`、影子 git `ShieldAlert`、定时任务 `CalendarClock`、等待发送 `Clock`、Goal `Target`、合流 `GitMerge`、赛马 `RaceHorse`（原先「马 + 状态字形」双前导 58px 已合并为单槽，状态字形改贴标题）。
- **② 所有行正文恒起于 36px**（`12 + 16 + 8`）：没有图标的展开行用 `RailLeadSpacer` 占位 —— 不再有「无图标行 32 / 有图标行 52」的错位。
- **④ 折叠箭头恒在行尾尾标槽**（右缘 `R-32`，展开顺时针 90°）：原行首箭头（后台任务 / 塔）迁到尾标槽；等待发送保留了行尾箭头但改为进槽；赛马新增箭头（原先整行可点却无任何展开指示）。
- **③ 同类数据一律落指标列**，右缘恒 `R-56`（`32 + 16 + 8`）：后台任务主行 `12 事件 15m 16s` ↔ 展开子代理行同列；变更主行 `+1197 −3` ↔ 文件行 `+12 −8` 同列；待办 `0/7`、工作流 `3/6`、塔 `已合并 7/10` 全部同线。
- **⑤ 隐藏槽恒 32px**：**不支持隐藏的行条（Goal / 定时任务 / 合流 / 等待发送 / 赛马）也必须留位**，右缘不再外凸 20px；可隐藏行条的 `EyeOff` 统一由壳渲染（`absolute right-1`，悬停浮现）。
- 行内动作按钮（Goal 的暂停/编辑/删除、赛马 CTA、上下文超窗的换模型/压缩）走 `RailTrailActions`：自适应宽度但右缘仍钉在 `R-32`，与所有行条的箭头同一条竖线。

#### 2. 行壳插槽原语（新增 `railRow.tsx`，与移动端 `RailRow.tsx` 同一架构）

`RailHeaderRow` / `RailHeaderButton` / `RailRow` / `RailLeadIcon` / `RailLeadSpacer` / `RailMetrics` / `RailTrail` / `RailTrailActions` / `RailChevron` / `RailHint`。几何、`pr-8` 隐藏槽、16px 图标槽、尾标占位、`EyeOff` 位置全部封装在壳内 —— **业务行条手里没有第二套字面量可抄**，也就写不出别的几何。

#### 3. 类别 chip 只表达类别（方案三：精细中性线框）

- 桌面 `BackgroundRail` / `CronRail` 的类别与状态 chip：`rounded-full bg-bg-active + text-ink-faint` → `rounded border border-line bg-bg-panel px-1.5 py-0.5 text-[10px] font-medium leading-none text-ink-soft`（单像素描边 + 正常次级文字对比度）。
- 移动端同口径：`mobile/src/components/RailRow.tsx` 新增 `RAIL_KIND_CHIP` 常量，`BackgroundRailPill` 的 `[子代理]` 同步改为细描边 chip，彻底摆脱离「已完成 / 禁用」的灰底暗示。

#### 4. 移动端同步（`RailRow.tsx` / `BackgroundRailPill` / `RaceStatusPill`）

- 新增 `RailTrailSpacer`（20px 尾标占位）：counts-only 行与**每个展开子行**末尾恒定留 20px，使展示指标（事件数 / 耗时 / 排期）与主行 `RailChevron` 槽同宽、同一条右缘线（此前只有带 `messageId` 的子行才有 20px 箭头槽，其余子行指标右顶 20px）。
- `RaceStatusPill` 由手写行壳（`flex items-center gap-1.5 px-3 py-1.5 text-[11.5px]`）改为 `RailRow` + `RailRowButton`，行首唯一 20px `RailIconSlot`（赛场马 + 公转环 / 状态点仍在槽内），折叠箭头进尾标槽。

#### 5. 架构防呆：三层硬防线（这是「以后忘了也不会歪」的关键）

| 层 | 手段 |
| :--- | :--- |
| 数值 | `railLayout.ts` 只剩一组常量（`RAIL_TITLE_INSET_PX=36` / `RAIL_TRAIL_SLOT_PX=16` / `RAIL_RIGHT_SLOT_PX=32` / `RAIL_METRICS_RIGHT_PX=56`）+ 完整 Tailwind 类名字面量 |
| 结构 | `railRow.tsx` 插槽原语唯一实现；`railRowClass()` 供自定义容器（可拖拽队列行）复用同一 class |
| 门禁 | `test/conformance/rails.conformance.test.ts` 新增 4 条源码判据 + 反例自检；`RailAlignment.test.tsx` 改为「先对原语断言一次几何，再对真实行条断言贯通」 |

源码判据（均带反例自检，判据必须能红）：①每个桌面行条必须真有 `<RailHeaderRow>`（只 `import` 不算接线）；②行条文件**禁止**出现 `pl-3 pr-8` / `items-center gap-2 py-1.5` / `absolute right-1 top-1/2` / `h-4 w-4 shrink-0 items-center justify-center` 这些行壳几何字面量；③类别 chip **禁止** `rounded-full bg-bg-active px-1.5`（disabled 灰底）；④`DESKTOP_RAIL_ALIGNMENT` 登记表与行条文件集合必须完全一致（新增行条漏登记即红）。

---

### 三、验证结果

- **桌面组件全量**：`npx vitest run src/renderer/src/components/` → **213 文件 / 1708 例全绿**（含改写后的 `RailAlignment.test.tsx` 9 例、`rails.conformance.test.ts` 15 例）。
- **移动端全量**：`npx vitest run mobile/src` → **2092 例**（改后定向复跑 `BackgroundRailPill` 23 例、`RailRow`、`RaceStatusPill.render` 8 例全绿）。
- **定向回归**（行条 + 门禁 + 受影响用例）：**258 例全绿**。
- **类型与门禁**：`tsc` web / mobile / test 三配置零错误；`agents-md check`（契约 514 条）、`ui-guard`（含 U9 EyeOff 唯一）、`check-reuse`、`hooks-guard`、`airspace-guard`、`contract-verify`（契约 542 已强绑定）全 OK。按契约 417 **未跑全量**。
- **待用户实测**：同时展开「待办 / 后台任务 / 文件变更」三条行条，看三处折叠箭头是否同一条竖线、后台任务主行与子代理行的「事件数 / 耗时」是否上下对齐、Goal 行条与赛马行条右缘是否与变更条齐平。
