# 4.354 自动任务绑定对话双端树形缩进与分组同构体系

> 2026-11-15 落地 · 自动任务（定时任务，桌面 `ScheduledView` / 移动端 `CronSheet`）绑定目标对话列表与选择对话弹窗（桌面 `SessionPickerModal` / 移动端 `SessionPickerSheet`）**会话树层级缩进与分组双端同构**体系：**① 共享会话树与分组编排层抽取**（下沉 `@shared/sessionTree` 模块，纯函数实现 `arrangeSessionTree` 沿 `parentId` 链上溯最近存活祖先与环检测防御、`groupSessionsByPosition` 双端统一口径工作区实体/项目/聊天分组、`mergeSessionUniverse` 归档与隐藏层穿透、`filterCollapsedTree` 分支折叠过滤与 `computeMobileRailProps` 导轨几何计算，双端零重复）；**② 桌面端左侧栏会话树接入与 CompactBranchRail 抽取**（桌面侧边栏对接共享编排层，抽出统一的极细树形导轨组件 `CompactBranchRail` 与 `CronSessionTreeRows` 复用容器，在 `ScheduledView` 绑定目标区与 `SessionPickerModal` 弹窗中落地 24px 梯级缩进、外置贯穿导轨、切引擎 `⇄` 徽标与折叠展开，彻底根除平铺罗列与 `↳` 冗余字符）；**③ 移动端组件复用与双端完全同构**（移动端 `sessionTree.tsx` / `projectGroups.ts` 全面对接共享编排，抽象 `MobileCronTargetTree` 容器，在 `CronSheet` 任务详情页与 `SessionPickerSheet` 抽屉中复用同轴导轨与 Section Header 分组底衬）。

---

## 背景与根因

用户反馈并提出优化诉求：
> 「移动端自动任务绑定对话都能显示对话的层级关系有缩进的，为何桌面不能。要双端同构，能复用左侧菜单列表组件更好」

### 根因分析（黄金判据：功能设计遗漏与双端架构同构）

1. **桌面端自动任务绑定列表缺少树形层级（功能设计遗漏）**：
   - 桌面端 `ScheduledView.tsx`（已绑定对话行）及 `SessionPickerModal.tsx`（选择对话弹窗）最初仅将对话列表按普通平面列表遍历渲染，子分支会话并未根据 `parentId` 进行缩进；
   - 在弹窗内早期仅通过 `{row.isBranch && <span>↳</span>}` 字符进行简单标注，缺乏视觉引导线，当存在深层 fork、切引擎派生会话时，用户完全无法分辨会话之间的父子血统关系与项目归属。
2. **编排逻辑散落各端缺少共享抽象（架构可复用性缺失）**：
   - 桌面侧栏（`Sidebar.tsx` / `sidebarModel.ts`）与移动端首页（`sessionTree.tsx` / `projectGroups.ts`）各自实现了一套会话树或分组排序逻辑，存在逻辑重复；
   - 自动任务模块若要支持相同层级展示，必须直接复用成熟的树形编排算法与导轨几何规范，避免各端重复发明轮子或行为分叉。

---

## 落地细节

### ① 共享编排层抽取（`src/shared/sessionTree.ts`）

- **`arrangeSessionTree`（通用树形展开算法）**：
  - 沿 `parentId` 向上回溯查找「当前展示集中最近存活的祖先」，若中间层被过滤或归档，自动挂接最近存活祖先，整链均不可见才回退到 root；
  - 内置环检测防御（Cycle Detection），命中循环引用时安全兜底至深度 0；
  - 深度软限制与封顶控制，严密保留同层级兄弟节点原本的排序权重。
- **`groupSessionsByPosition`（双端同源分组）**：
  - 统一判定口径：优先聚合多目录工作区实体（命名 Workspace），次之归入单目录项目（Project），其余纯会话归入默认「聊天（Chat）」分组。
- **衍生工具函数**：
  - `mergeSessionUniverse`：展示集与隐藏/归档集合并，防止跨层级祖先断链；
  - `filterCollapsedTree`：根据用户折叠状态过滤已收拢的分支子节点；
  - `computeMobileRailProps` / `RAIL_LINE_COLOR`：移动端统一导轨几何线段推导。

### ② 桌面端复用与组件抽取（`Sidebar.tsx` / `SessionRow.tsx` / `CronSessionTreeRows.tsx`）

- **`CompactBranchRail` 抽取**：
  - 从 `SessionRow.tsx` 中解耦出紧凑树形分支导轨，外置导轨贯穿线与拐角平滑连接；
- **`CronSessionTreeRows.tsx` 新增复用**：
  - 统一封装自动任务绑定会话树渲染组件，包含工作区/项目/聊天分组标题卡片、各层级 24px 步进内边距缩进、树形导轨分支线、父节点折叠切换按钮（ChevronDown / ChevronRight）、切引擎 `⇄` 标识以及多选/反选 Checkbox；
- **落地 `ScheduledView.tsx` 与 `SessionPickerModal.tsx`**：
  - `ScheduledView.tsx`：在定时任务编辑态下的「已绑定对话」区域直接渲染 `CronSessionTreeRows`，直观呈现所选对话的树状结构；
  - `SessionPickerModal.tsx`：彻底移除旧版 `arrangeModalSessions` 与 `ModalBranchRail` 及 `↳` 字符，全面接入 `CronSessionTreeRows`，支持分组批量选中、单项选择、分支折叠与过滤。

### ③ 移动端对齐与组件复用（`sessionTree.tsx` / `MobileCronTargetTree.tsx`）

- **首页编排对接**：
  - `mobile/src/components/sessionTree.tsx` 与 `mobile/src/pages/projectGroups.ts` 改造为调用 `@shared/sessionTree`，消除重复实现；
- **`MobileCronTargetTree.tsx` 新建**：
  - 在移动端提炼独立的绑定会话树组件，供 `CronSheet.tsx`（自动任务详情抽屉）与 `SessionPickerSheet.tsx`（选择对话抽屉）共用；
  - 严格保持 20px 梯级缩进、父节点下引线无缝对接、`rounded-bl-[8px]` 饱满拐角及末尾子分支零悬空尾巴，双端视觉心智完全对齐。

---

## 2026-11-19 追加：绑定目标列表运行态引擎星轨（双端同构）

- **诉求与根因**：用户要求「勾选绑定对话的列表，运行中的对话最好有星芒环绕引擎图标的效果。双端同构」。绑定目标列表此前只把引擎图标当静态身份标识，未像侧栏会话行与手机首页会话卡那样把运行态收敛到引擎图标位；同一运行态在不同列表表达不一致，属功能设计遗漏补齐。
- **统一视觉（`src/shared-ui/components/PlanetOrbit.tsx`）**：桌面 `SessionPickerModal.tsx` / `CronSessionTreeRows.tsx` 与手机 `SessionPickerSheet.tsx` / `MobileCronTargetTree.tsx` 的引擎图标外层统一挂载共享 `PlanetOrbit`（`targetSize=14` / `orbitRadius=10` / `starSizes=[2.1,1.7,1.4]`），三颗星芒错峰公转，不改变树形导轨、复选框、行高与标题列布局。
- **运行态判据**：`running`、真实投递在途、后台仍运行三类会话点亮星轨，空闲会话不显示。桌面读 `dispatching` + `useBackgroundRunningIds()`，手机读 `dispatching` + `digests[id].bg` + `bgActive/xagentActive`，均复用 `@shared/boardSessions.isBackgroundRunning` 门槛；不把 `starting` 冷启动误画成对话运行。
- **验证**：桌面选择弹层 / 已绑定目标树与手机选择抽屉 / 已绑定目标树各新增运行态星轨用例，覆盖 `running` / `dispatching` / `background` 三类正例与 `idle` 反例；临时把渲染门禁改为 `false` 后四条用例精确转红，恢复即绿。定向相关套件 46 文件 / 216 例全绿，按契约 417 未跑全量。

---

## 验证与测试保障

1. **自动化单测（定向 100% 通过）**：
   - 核心会话树逻辑：`src/shared/sessionTree.test.ts`（7 项全部通过）；
   - 桌面端弹窗与行条：`src/renderer/src/components/cron/SessionPickerModal.test.tsx`（9 项通过）、`src/renderer/src/components/ScheduledView.boundTree.test.tsx`（5 项通过）；
   - 移动端抽屉与树：`mobile/src/components/cron/SessionPickerSheet.test.tsx`（10 项通过）、`mobile/src/components/CronSheet.boundTree.test.tsx`（4 项通过）；
   - 侧栏与移动端首页扩展回归：53 个文件共 388 条测试用例全部绿灯。
2. **静态门禁检查**：
   - `scope-guard`：声明改动面 17/17 全部合规通过；
   - `oxlint`：17 个文件 0 错误；
   - `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `check-deps` 全部通过。
3. **类型系统检查**：
   - 本次改动涉及的 17 个文件在 `web`、`mobile` 及 `test` 的 `tsconfig` 下均无新增错误。

> [← 返回总览](../index.md)
