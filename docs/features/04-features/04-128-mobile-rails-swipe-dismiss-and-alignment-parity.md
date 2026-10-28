# 4.128 移动端输入框上方 Rail 行条全链路交互与几何重构

> 模块：`mobile/src/components/`（`PlanWidget.tsx`、`ChangesStatusPill.tsx`、`SwipeRail.tsx`、`LiveScreenPill.tsx`）· `mobile/src/pages/`（`SessionPage.tsx`）· `src/renderer/src/components/`（`PlanWidget.tsx`）· 双端多语言与单元测试  
> 状态：已交付 · 生产实装  
> 类别：功能设计遗漏补齐 · 移动端交互重塑 · 双端视觉与排版同构收口

---

## 1. 背景与用户痛点

移动端输入框（Composer）上方常驻叠层行条（Rails），用于承载待办任务进度（`PlanWidget`）、工作区文件改动统计（`ChangesStatusPill`）、隔离区待合流提交（`mergeBar`）及画面实时观测（`LiveScreenPill`）。随着功能演进，用户在真实手机端使用时连续指出数项严重破坏产品质感与心智的交互和排版硬伤：

1. **常驻生硬 X 按钮的视觉杂质感**：行条右侧此前常驻显示大叉号 `X`，在手机窄屏上产生强烈的“广告弹窗横幅”与“待办催债”心理焦虑感，同时破坏了行条“点击可深入查看详情”的行为引导（Affordance），用户直呼“常驻几个 X 我总觉得不好看呢”；
2. **关闭后有变化不复活（Snooze 语义缺失）**：用户在桌面和手机端关闭待办行条后，后续引擎产生新进展或启动新回合，待办行条均不再出现，导致关键进度永久隐匿，属功能设计遗漏；
3. **右侧图标与文本双重参差错位**：
   - 合流行条右侧此前直接写死包含字符 `'合并 »'` 的纯文本，无定宽居中插槽，导致图标与下方改动行条的右向箭头偏开整整 10px；
   - 待办行条计数文字写死了 `mr-1.5`（加上父级 `gap-1.5` 空出 12px），而改动条为 6px、合流条为 0px，导致右侧所有文本文字右边缘参差不齐；
4. **展开项对号比 Header 箭头更靠左（左基准线倒错）**：待办行条展开后，每一项的绿色对勾比 Header 折叠箭头向左突出了整整 3.5px，反直觉地呈现出“子项比父级标题更靠左”的错位层级；
5. **Rail 图标与正文卡片风格割裂**：正文消息流中的 `TodoCard` 采用优雅的中性弱化圆圈勾选体系（`CircleCheck` / `Circle`），而双端 Rail 行条内却错误地写成了鲜艳的绿色裸勾 `Check` 与手画 CSS 小圆圈，同屏展示时风格严重割裂。

---

## 2. 核心改动与技术实现

### 2.1 移除常驻 X · 通用向左滑动隐藏手势容器（`SwipeRail.tsx`）

彻底移除行条右侧常驻的 `X` 按钮，封装 `mobile/src/components/SwipeRail.tsx` 通用轻量手势抽屉容器：

* **默认纯净态**：右侧统一恢复为在 `flex h-5 w-5 shrink-0 items-center justify-center` 定宽居中插槽内的浅灰色微箭头 `<ChevronRight size={12} className="shrink-0 text-ink-faint" />`，界面绝对纯净，视觉零噪点；
* **横滑手势（Swipe Reveal）**：
  - 手指在行条上向左滑动（TouchMove 智能识别水平意图锁，不与消息流垂直上下滚动冲突）；
  - 向左滑动达到阈值（$dx \le -24\text{px}$）松手，行条吸附停留在 `translateX(-68px)`，右侧背景渐变层平滑露出精致圆角胶囊按钮（内置 `<EyeOff size={11} />` + `隐藏` 文字）；
  - 未达阈值或向右扫，松手通过 `.swipe-settle` 类以 280ms 弹性曲线平滑弹回原位；
  - 展开露出态下点按内容区任意位置自动收回原位，防误触展开抽屉；
* **贯穿长滑直接隐藏（Deep Swipe）**：快速向左一甩或物理位移超过 110px 时，松手直接触发隐藏；
* **后置反馈与撤销安全网（Post-action Feedback & Undo）**：
  - 触发隐藏后，行条以 `rail-row-out` 向上平滑折叠收拢（210ms）；
  - 屏幕底部弹出 Toast 提示（`“待办已暂时隐藏，有新进展时会自动出现”` / `“文件改动已暂时隐藏，有新修改时会自动出现”`），并带 **`[撤销]`** 按钮（保留 4.5 秒）；
  - 点击“撤销”立即清空 dismissed 状态，行条原地重新弹回。

### 2.2 隐藏后有更新自动复活（双端同构 Snooze 机制）

在桌面端（`src/renderer/src/components/planVisibility.ts`）与移动端（`mobile/src/components/planVisibility.ts`）同构实现基于快照签名的防隐藏机制：

* **待办行条关闭键**：`planDismissKey = planSignature(plan)@currentTurnId`；
  - 同回合待办无变更：保持隐藏；
  - 待办真更新（条目增删、内容变动、状态翻转 pending→in_progress→completed）：签名变化，行条自动重新弹出；
  - 新回合起跑（回合号自增，即使引擎未重推 plan）：回合分量变化，行条随新工作自然复活；
* **文件改动行条关闭键**：以 `changesSignature(entries)` 为键，增删文件、行数变更或 tracked 状态翻转时自动重新弹出。

### 2.3 垂直贯通与右基准线严格对齐（消除参差错位）

* **箭头居中中心线**：`PlanWidget`、`ChangesStatusPill`、`mergeBar`、`LiveScreenPill` 最右侧统一定宽为 `flex h-5 w-5 shrink-0 items-center justify-center` 插槽，在 `px-3`（12px）容器内，中心线严格锁定在 $x = \text{width} - 12 - 10 = \mathbf{\text{width} - 22.0\text{px}}$；
* **文本右基准线绝对对齐**：
  - 移除 `PlanWidget.tsx` 计数文字上的冗余 `mr-1.5`；
  - 补齐 `SessionPage.tsx` 合流行条与 `LiveScreenPill.tsx` 画面观测行条中的 `gap-1.5`（6px）；
  - 所有右侧文本（无论是 `6/11`、`+2337 −448`、`合并` 还是 `观看`），其右边缘全部锁定在 $x = \text{width} - 32 - 6 = \mathbf{\text{width} - 38.0\text{px}}$，实现文字与图标右基准线绝对对齐。

### 2.4 展开项图标对齐与正文 `TodoCard` 双端像素级同构

* **展开项首位图标槽统一定宽**：将 `PlanWidget.tsx` 展开项图标槽从 14px 的 `RowIconSlot` 升级为与 Header 严格一致的 `flex h-5 w-5 shrink-0 items-center justify-center`，间距保持 `gap-1.5`（6px），使对号中心线与 Header 箭头严格对齐在 $x = \mathbf{22.0\text{px}}$，文本起始列对齐在 $x = \mathbf{38.0\text{px}}$，彻底修复对号靠左断层；
* **图标体系双端同构**：桌面端（`src/renderer/src/components/PlanWidget.tsx`）与移动端（`mobile/src/components/PlanWidget.tsx`）全面弃用绿色裸勾 `Check` 与手画 CSS 小圆圈，统一采用正文 `TodoCard` 规范：
  - 已完成：`<CircleCheck size={13} className="shrink-0 text-ink-faint" />`（中性弱化色外圆内勾）；
  - 未开始：`<Circle size={13} className="shrink-0 text-ink-faint" />`（13px 标准外圆）；
  - 进行中：`<BrandSpinner size={13} className="shrink-0 text-accent" />`（金色 AI 星芒）。

### 2.5 隐藏胶囊图标原语化与 `X` 退场（2026-10-28 追加，功能设计遗漏收口）

* **问题**：移动端左滑胶囊虽已是 EyeOff +「隐藏」，但图标直接 `import { EyeOff } from 'lucide-react'`；桌面行条同期还混用 `X` 画隐藏按钮（`ChangesBar` / `PlanWidget` / `ShadowGitRail` / `TowerRail` / `ContextOverflowRail`），同一动作双端三种图形，`X` 又与弹窗关闭语义冲突。
* **收口**：新增共享原语 `src/shared-ui/components/RailDismissButton.tsx`（`RailHideIcon` + `RailDismissButton`，24×24 图标槽、`data-rail-dismiss` / `data-rail-hide-icon` 锚点、`forwardRef`）。`SwipeRail` 的隐藏胶囊改用 `RailHideIcon`；桌面 6 条行条改用 `RailDismissButton`。`X` 仅保留给真正的弹窗/抽屉关闭。
* **门禁**：`scripts/ui-guard.mjs` U9 扫描 22 个叶子行条 + 2 个装配容器：隐藏语义的 `X`、叶子行条裸 import lucide `EyeOff`、带隐藏语义却非原语/不含 `RailHideIcon` 的按钮一律阻断 `typecheck:web`，`--selftest` 覆盖 4 类违例与 3 类正例。
* **验证**：迁移前 U9 在真实仓库命中 10 处违规，迁移后 24 个文件全绿；`SwipeRail.test.tsx` 增加「隐藏胶囊含 `data-rail-hide-icon` 且无 `.lucide-x`」断言；移动端 `tsc` 0 错误。

---

## 3. 关键改动文件清单

| 文件路径 | 改动说明 |
| :--- | :--- |
| `mobile/src/components/SwipeRail.tsx` | 新增通用轻量横滑隐藏手势抽屉容器（支持轻滑吸附露出、长滑直接隐藏、内容拦截防误触与 Toast 撤销）；隐藏胶囊图标改吃共享 `RailHideIcon`（2026-10-28） |
| `mobile/src/components/SwipeRail.test.tsx` | 新增 `SwipeRail` 手势动力学与交互逻辑单元测试（4/4 PASS）；补充隐藏胶囊为 EyeOff 且无 `X` 的断言（2026-10-28） |
| `src/shared-ui/components/RailDismissButton.tsx` | 新增双端唯一隐藏原语：`RailHideIcon`（EyeOff）+ `RailDismissButton`（24×24、aria-label、结构锚点、forwardRef）（2026-10-28） |
| `src/renderer/src/components/RailDismissButton.tsx` / `mobile/src/components/RailDismissButton.tsx` | 双端薄 re-export 包装器，登记 `scripts/shared-ui-registry.json`（2026-10-28） |
| `scripts/ui-guard.mjs` | 新增 U9 Rail 隐藏图标守卫（X 隐藏语义 / 裸 EyeOff / 非原语按钮），扫描 24 个行条文件并带 `--selftest`（2026-10-28） |
| `mobile/src/components/PlanWidget.tsx` | 移除常驻 X 接入 `SwipeRail`；最右侧恢复 `h-5 w-5` 微箭头；展开项改用 `h-5 w-5` 插槽；图标体系对齐正文 `CircleCheck`/`Circle`；移除计数 `mr-1.5` |
| `mobile/src/components/ChangesStatusPill.tsx` | 移除常驻 X 接入 `SwipeRail`；最右侧恢复 `h-5 w-5` 定宽微箭头与标准 `gap-1.5` |
| `mobile/src/components/LiveScreenPill.tsx` | 最右侧补齐 `h-5 w-5` 定宽微箭头与 `gap-1.5` 间距 |
| `mobile/src/pages/SessionPage.tsx` | 合流行条右侧操作区补齐 `gap-1.5`，使“合并”文本与箭头插槽间距标准化 |
| `src/renderer/src/components/PlanWidget.tsx` | 桌面端待办行条图标体系对齐正文 `TodoCard`，使用 `CircleCheck`（`text-ink-faint`）与 `Circle`（13px） |
| `mobile/src/i18n/types.ts` / `zh.ts` / `en.ts` | 增加 `railHide`、`railUndo`、`todoDismissToast`、`changesDismissToast` 等多语言词条；纯净化合流文案 |
| `mobile/src/components/PlanWidget.test.tsx` | 补齐横滑隐藏、展开项 `h-5 w-5` 同轴对齐与 `CircleCheck`/`Circle` 契约断言（7/7 PASS） |
| `mobile/src/components/ChangesStatusPill.test.tsx` | 更新右侧微箭头与横滑手势相关单测（11/11 PASS） |
| `mobile/src/pages/SessionPage.planWidget.test.tsx` | 更新集成测试断言适配 `SwipeRail` DOM 结构（1/1 PASS） |
| `mobile/src/pages/SessionPage.worktreeBadge.test.tsx` | 新增合流条右侧文字与微箭头插槽同轴对齐单测（7/7 PASS） |

---

## 4. 验证结果

1. **测试套件全绿**：
   - 桌面端：`src/renderer/src/components/MessageItem.todoCard.test.tsx` 通过（1/1 PASS）；
   - 移动端：`SwipeRail.test.tsx`（4/4）、`PlanWidget.test.tsx`（7/7）、`ChangesStatusPill.test.tsx`（11/11）、`LiveScreenPill.test.tsx`（6/6）、`SessionPage.worktreeBadge.test.tsx`（7/7）全量通过；
   - 移动端全量套件：99 个测试文件、435 个单元测试 100% 全部通过。
2. **生产构建验证**：
   - 移动端执行 `npm run build`（图标生成 + `tsc --noEmit` + `vite build`）编译打包成功，0 错误，0 警告。
