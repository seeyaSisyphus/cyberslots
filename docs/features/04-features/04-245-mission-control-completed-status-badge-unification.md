# 4.245 总控台卡片「已完成」徽章配色收口与状态映射解耦（消除同文案异色 · idle/closed 统归绿色 bg-ok · 隔离底层引擎生命周期干扰 · 未读黄点与 TODO 进度条正交独立 · 契约 192）

## 1. 业务背景与用户诉求

总控台（Mission Control）是 CyberSlots 的全局多引擎任务看板与并发监控大视窗。用户在总控台可全景纵览正在执行（Running）、等待审批/交互（Awaiting）与近期完成（Done）的全部会话卡片。

在实际使用过程中，用户结合界面截屏反馈关键视觉与认知困惑：
> **用户反馈**：「总控台已完成里各个卡片右上角的“已完成”颜色怎么不一样，已完成左侧还有一个小圆点白色和绿色的？」

界面截屏特征明确：
1. **同文案异色**：在「最近完成」看板列中，多个并列卡片右上角同样写着「已完成」状态文案，但部分卡片呈现**绿色圆点 + 绿色文字**，另一部分卡片呈现**灰白圆点 + 灰白色文字**；
2. **多圆点共存**：部分卡片除状态圆点外，左侧还有一个独立的小黄色圆点；
3. **与 TODO 进度无关联**：有的卡片 TODO 进度条显示 `3/3`（全部完成），但仍呈现灰白「已完成」；有的卡片无 TODO，却呈现绿色「已完成」。用户易误将灰白与绿色误判为“任务完成质量不同”或“TODO 是否全部完成”。

---

## 2. 根因剖析与黄金判据

### 2.1 根因分析：底层生命周期状态泄露至统一展示层

排查 `src/renderer/src/components/mission/SessionCard.tsx`，确认根因在于**状态样式映射表（`STATUS_STYLE`）粗暴复用了底层会话连接生命周期状态，导致同一业务展示文案出现了多套颜色映射**：

```tsx
const STATUS_STYLE: Record<string, { dot: string; text: string }> = {
  starting: { dot: 'bg-accent', text: 'text-accent' },
  running: { dot: 'bg-accent animate-pulse', text: 'text-accent' },
  bgRunning: { dot: 'bg-accent', text: 'text-accent' },
  awaiting: { dot: 'bg-warn animate-pulse', text: 'text-warn' },
  interrupted: { dot: 'bg-warn', text: 'text-warn' },
  error: { dot: 'bg-err', text: 'text-err' },
  idle: { dot: 'bg-ok', text: 'text-ok' },
  closed: { dot: 'bg-ink-faint', text: 'text-ink-faint' }, // 👈 此处为灰白
};
```

而在卡片状态文案渲染分支中（`SessionCard.tsx`）：
- 当状态为 `idle` 或 `closed`（且无 `dispatching` 或 `bgRunning`）时，文案统一回落至 `t('statusDone')`（即中文「已完成」）；
- **`idle`**：表示会话就绪且无活跃回合，底层引擎适配器（Adapter）通常处于连接保活态，映射为 `bg-ok / text-ok`（绿色）；
- **`closed`**：表示会话关闭态（例如应用冷启动从磁盘恢复历史会话、或会话被显式挂起/释放了底层引擎适配器句柄），映射为 `bg-ink-faint / text-ink-faint`（灰白色）；
- 底层连接句柄的存在与否属于**引擎资源生命周期管理细节**，会话本身的回合任务早已结束。展示层未对「已完成」语义进行收敛，将内部的 `idle` 与 `closed` 分裂展示，导致用户误认为任务完成度存在等级差异；
- 额外的金色小圆点来源于 `meta.unread`（表示有用户尚未查看的输出），而 TODO 任务进度来源于 `PlanBar`（表示执行计划清单项比率），两者与回合完成状态正交，不应混为一谈。

### 2.2 判据结论：功能设计遗漏与状态展示规范收口

此问题属于**总控台看板卡片展示层的状态映射设计遗漏与视觉规范收口**：
- 系统设计看板卡片时，仅凭字典映射建立了 `status -> color`，漏掉了在「已完成」这一统一最终业务形态下，将底层 `closed` 与 `idle` 的异色表现彻底归口收敛；
- 必须确立「用户可见语义决定颜色」的原则：文案既同为「已完成」，颜色即必须绝对一致，不可泄露底层资源回收细节；未读指示（金色圆点）与任务计划完成度（PlanBar）维持正交独立。

---

## 3. 核心改动与落地细节

### 3.1 状态样式映射收敛（`src/renderer/src/components/mission/SessionCard.tsx`）

在 `SessionCard.tsx` 的 `STATUS_STYLE` 中，将 `closed` 状态的圆点与文字颜色同构收口为 `bg-ok` 与 `text-ok`：

```tsx
const STATUS_STYLE: Record<string, { dot: string; text: string }> = {
  starting: { dot: 'bg-accent', text: 'text-accent' },
  running: { dot: 'bg-accent animate-pulse', text: 'text-accent' },
  bgRunning: { dot: 'bg-accent', text: 'text-accent' },
  awaiting: { dot: 'bg-warn animate-pulse', text: 'text-warn' },
  interrupted: { dot: 'bg-warn', text: 'text-warn' },
  error: { dot: 'bg-err', text: 'text-err' },
  idle: { dot: 'bg-ok', text: 'text-ok' },
  // 已完成徽章不区分空闲与关闭态，避免引擎生命周期造成同文案异色。
  closed: { dot: 'bg-ok', text: 'text-ok' },
};
```

改动收益：
1. **消除异色认知混乱**：无论会话处于活跃空闲（`idle`）还是已释放连接的关闭态（`closed`），总控台看板上的「已完成」徽章与状态圆点均统一呈现为明晰的绿色（`var(--ok)`）；
2. **正交语义隔离**：
   - **完成状态**：统一绿色（`text-ok` + `bg-ok` 圆点）；
   - **未读提示**：独立金色小圆点（`bg-accent`），已读后自然消失；
   - **任务进度**：由卡面下方的 `PlanBar`（横向绿色细条 + `done/total` 数字）单独忠实表达，不再受状态圆点干扰；
3. **其他状态零干扰**：`running`（金色 BrandSpinner）、`starting`（金色静态点）、`awaiting`（黄问号呼吸）、`error`（红点）、`interrupted`（琥珀点）等行为完全保持不变。

---

## 4. 自动化测试与全量验证

### 4.1 新增专属状态徽章测试套件（`SessionCard.status.test.tsx`）

新增 `src/renderer/src/components/mission/SessionCard.status.test.tsx` 专属单元测试，全面覆盖 15 项状态与展示断言：
- `idle` 状态在 `done` 列渲染绿色「已完成」与绿色圆点（`text-ok` + `bg-ok`，无 `text-ink-faint`）；
- `closed` 状态在 `done` 列渲染绿色「已完成」与绿色圆点，与 `idle` 视觉表现 100% 同构；
- 未读会话独立保留未读金色圆点（`bg-accent`），状态徽章保持绿色不变；已读会话不展示未读金点；
- 无 TODO 任务、空 TODO 列表、TODO 全部完成（3/3）以及部分未完成（1/3）时，完成状态徽章配色恒定为绿，杜绝因计划完成度意外篡改状态徽章；
- `running`、`awaiting`、`error`、`interrupted` 状态保持各自的原有类名、配色与专属图标。

运行命令：
```bash
npx vitest run src/renderer/src/components/mission/SessionCard.status.test.tsx
```
测试结果：**15 / 15 全部通过**。

### 4.2 关联组件回归测试

运行总控台核心回归套件：
```bash
npx vitest run src/renderer/src/components/mission/SessionCard.steer.test.tsx src/renderer/src/components/mission/MissionControl.runningOrder.test.ts
```
测试结果：**15 / 15 全部通过**（无任何功能回归）。

---

## 5. 架构与设计规范沉淀（契约 192）

在根目录 `AGENTS.md` 沉淀第 192 条设计与研发契约：

> **192. 总控台卡片状态徽章配色解耦与已完成统一收敛契约（强制）**：总控台（MissionControl / SessionCard）卡片状态徽章呈现必须严格解耦用户可见业务状态与底层引擎生命周期；已完成状态（`idle` 与 `closed`）徽章文字与圆点必须一律统归为绿色（`text-ok` + `bg-ok`），严禁因适配器关闭回收或恢复历史会话等底层 `closed` 状态导致同为「已完成」文案却呈现灰白异色；未读状态恒定由独立金色圆点（`bg-accent`）正交表达，任务计划完成率由 TODO 进度条（PlanBar）独立承载，三者语义正交互不连带。

同时同步修正 `AGENTS.md` 中【会话状态图标统一映射（SSOT）】说明，明确已完成状态统一绿色收敛口径。

---

> [← 返回总览](../index.md)
