# 4.338 移动端首页与对话页交互与视觉精致度收口

## 1. 概述与设计背景

随着会话数量增长（如 `cyberslots` 单工作区含 70+ 会话）与高频连续编程工具调用的展开，移动端在长期真机实测中暴露出两大核心使用体验痛点：

1. **首页大组展开的「信息黑洞」与视觉杂乱**：
   - 包含大量历史会话的项目组在展开后直接生成长达数十屏的平铺卡片流，滚动负担极重；
   - 折叠时无法直观感知组内是否有正在在途执行（`running`/`awaiting`/`dispatching`）的会话，迫使用户必须手动展开排查；
   - 单项目工作区在卡片上重复呈现冗余项目目录名，且赛马徽标在包含分支的卡片上与更新时间排布脱节；列表触底时底部羽化遮罩未能及时让位。

2. **对话页输入卡与工具产物的「视觉超重与层级割裂」**：
   - 输入框上方的 `TopRails` 行条沿用桌面端内缩边距，在手机窄屏上与 `24px` 大圆角卡片碰撞形成生硬的「窄脖子凸台」；若生硬满宽削角拼接则会变成 130px 高的笨重「后台面板砖」；
   - 连续编辑多个文件时，流内生成连续多个 100% 实线粗框的大白方盒（`rounded-xl border-line py-2`），视觉存在感压过 AI 文字结论；
   - 输入框未输入时发送按钮样式脱离桌面端同构规范，且右侧按钮半径未与 24px 外框圆角达成 8px 同心圆环贴合。

本轮优化在严守架构棘轮（`arch-budget-guard` 零增长）、无边框毛玻璃规范（契约 14/111）与性能约束（契约 315）前提下，完成纯表现与交互层的轻量提纯。

---

## 2. 核心改动细节

### 2.1 首页大组限流与阶梯加速全展（7 → +10 → +15 → 全部 · `@shared/groupExpand`）

- **双端共用展开阶梯单一真源（`src/shared/groupExpand.ts` 新建）**：
  - `GROUP_VISIBLE_DEFAULT = 7`：组内初始默认展示前 7 棵树（手机端占 70% 屏高，首屏自然露出下一个项目组头，杜绝被单个长跑大组吞没视口）；
  - `GROUP_VISIBLE_STEPS = [7, 17, 32]`：阶梯累计停靠点，步进值分别为 `+10`（7→17）与 `+15`（17→32）；
  - `GROUP_VISIBLE_ALL_STEP = 3`：第 3 次点按直接全展（`limit = Infinity`），严格遵循人机交互「三击法则（Three-Click Rule）」，根除无休止分页的点击疲劳。
- **方案 A 锁定规约步进文案（所见即所定）**：
  - 树内若含 Fork/分支子会话，实际展开的会话卡片数会多于树数（例如 10 棵树内含 6 条子分支时展开 16 条卡片）；为杜绝向用户展示怪异的非规约数字（如 `展开 16 条`），文案严格锁定规约步进值：
    - 阶段 0：`展开 10 条（剩余 N 条） ⌄`
    - 阶段 1：`展开 15 条（剩余 M 条） ⌄`
    - 阶段 2：`展开剩余 K 条 ⌄`（最后一跳才出「剩余」口径）
    - 阶段 3（全展）：`收起至前 7 条 ^`（点击折回 7 条）。
- **运行中会话绝对豁免权（核心契约）**：
  任何包含 `running`、`awaiting`、`dispatching` 或赛马在途会话的树，**强制全量展示，绝不受限流截断影响**。
- **PWA 生命周期记忆（`HomePage.tsx`）**：
  - 组内已展开档位（`groupSteps`）持久化至 `localStorage['cs.mobile.home.groupSteps']`；进会话再返回首页时原样恢复，绝不因页面卸载重挂而回退到 7 条；
  - 组头折叠（整组收起）时原子复位阶梯至 0，保持折叠即紧凑心智。
### 2.2 组头与会话卡片降噪

- **`PositionGroupHeader` 态势化**：
  - 提取为独立表现组件 `PositionGroupHeader.tsx`，大幅为 `HomePage.tsx` 减重；
  - 折叠态当组内存在活跃会话时挂载 `PlanetOrbit` 天体星轨动效并将图标点亮为品牌金；
  - 存在待决策（`awaiting`）或未读会话时，在组头会话计数右侧点亮琥珀/金色指示微标，根除折叠“盲盒”。
- **`SessionCard` 去重与右对齐贯通**：
  - 位置组（项目组 / 聊天组 / 工作区组）组内一律隐藏冗余的父目录行与元信息行（`hideFolder`），目录身份由组头单点承载；脱离分组的置顶区与平铺视图保留目录行（判定口径与演进见 §2.8）；
  - 标题行元素装配顺序标准化：标题占据弹性空间，赛马标（`🏇`）紧挨时间左侧呈现，相对时间在整行最右端通过 `shrink-0 tabular-nums ml-1` 像素级纵向贯通对齐；
  - 动态滚动侦测：列表触底（`atListBottom`）时自动淡出底部羽化渐变遮罩。

### 2.3 对话页输入卡与行条同宽独立悬浮

- **`TopRails` 独立悬浮轻胶囊与幽灵灰线根除（BP-UI-008）**：
  - 移除原先与圆角冲突的 `mx-[18px]` 凸台与直接焊死削角拼接；
  - TopRails 采用独立的 `mb-1.5 overflow-hidden rounded-2xl`，与下方输入卡保持 `6px` 呼吸留白与同宽布局，外表轻薄通透；
  - **根除输入框上方 2px 幽灵灰线**：`SessionPage.tsx` 此前在 `railsActive` 门控中误塞入 `!!runtime?.retry`（TopRails 实际并无重试条目），导致带重试快照的会话挂载了无子组件的空外壳，带边框塌陷为 2px 灰线。修复彻底剔除该幽灵门控，并给容器挂载 `empty:hidden` 双重防御。
- **输入框完整四向饱满大胶囊**：
  - 输入框外框始终保持完整的四向 `24px` 超椭圆大圆角（`rounded-modal`），彻底消除被上层行条削平顶角的矩形面板感；
  - 手机触屏端占位符精简为纯净的 `输入消息…`（`Message…`），移除桌面端特定的「Enter 发送」文案。
### 2.4 流内文件编辑卡（`EditCard`）轻量减重

- **对齐桌面端几何尺度**：
  - 从偏圆胖的 `rounded-xl py-2` 收紧为利落的 `rounded-lg py-1.5 px-2.5`（高度降至 28~30px，与桌面端 `MessageItem` 同构）；
- **去实线粗重框感**：
  - 边框与底衬改为半透浅底 `border-line/45 bg-bg-panel/35`，消除连续几个大实线白框喧宾夺主的压迫感，烘托 AI 正文。

### 2.5 底栏同心圆与发送态同构

- **底栏控件统一 32px 齐高（契约 103/111）**：
  - 语音按钮与发送按钮统一收紧为 `32px`（`h-8 w-8`）；
  - 严格满足 $R_{\text{inner}} (16\text{px}) + \text{Padding} (8\text{px}) = R_{\text{outer}} (24\text{px})$ 同心圆环律；
  - 会话选项 `＋` 替换为 2px 线性矢量 `<Plus size={16} />`。
- **发送按钮未输入态对齐桌面端**：
  - 未输入/空草稿时采用 `bg-accent text-white disabled:opacity-30`，白箭头叠在 30% 半透金色底上呈现柔和发灰金调，与桌面端完全统一；输入文字即刻点亮为 100% 饱满金色。
- **`ContextRing` 完整底环**：
  - 保持 `2px` 描边与 `var(--line)` 清晰底轨，消除在浅色底上接近隐形导致的残缺断圈观感。

### 2.6 桌面侧栏组内展开同步对齐（双端同构）

- **侧栏 `ShowMoreToggle` 接入共享阶梯（`SidebarGroups.tsx` / `sidebarModel.ts`）**：
  - 桌面 `GROUP_VISIBLE_LIMIT` 从 10 调整为共享 `GROUP_VISIBLE_DEFAULT = 7`；
  - 点击「展开」通过 `nextGroupVisibleLimit` 沿 7 → 17 → 32 → 全部阶梯跃迁，点「收起」回落至 7；
  - 按钮文案接入共享 `groupShowMoreCopyKind` 与新增 i18n 词条 `sidebarShowMoreSteps`（`展开 {n} 条（剩余 {m} 条）`）及 `sidebarShowMoreRest`（`展开剩余 {n} 条`）。

### 2.7 移动端输入框上方悬浮卡（TopRails 浮岛）视觉与交互重塑

- **浮岛材质与正文文件编辑卡（`EditCard`）同构**：
  - 外层容器圆角统一收敛为饱满克制的 `rounded-[18px]`，与下方输入框 `rounded-[24px]` 达成同心收拢；
  - 边框与背景彻底告别粗笨大白块，严格对齐正文流 `EditCard` 标准参数：`border: 1px solid color-mix(in srgb, var(--line) 45%, transparent)`（`border-line/45`）+ `background: color-mix(in srgb, var(--bg-panel) 35%, transparent)`（`bg-bg-panel/35`）+ `backdrop-blur-xl` + 柔和环境微阴影（`box-shadow: 0 2px 12px rgba(0,0,0,0.04)`）；
  - 全量子行条（`ChangesStatusPill`、`BackgroundRailPill`、`GoalStatusPill`、`LiveScreenPill`、`WorkflowRailPill`、`PlanWidget`、`ContextOverflowPill`、`ShadowGitPill`、`TowerPill`）内部背景全量收敛为 `transparent`，彻底透出浮岛半透底色，浑然一体。
- **全量子行条统一锁死 34px 基准行高**：
  - 修复此前后台任务（32px）与改动行（28px）等子行条垂直节奏大小眼问题，所有子行条与队列 header 统一强制挂载 `min-h-[34px] px-3 py-1.5`；
  - 触控按压反馈由生硬文字变淡升级为移动端原生微底色高亮 `active:bg-ink/[0.04] transition`。
- **根除双重边框（Double Border）重叠发重（严格落实契约 443 单向顶线范式）**：
  - 彻底移除 `SessionPage.tsx` 中 `queueVis` 队列容器与 `mergeBar` 容器身上的 `borderBottom`；
  - 修正 `CronRail.tsx` 违规的 `borderBottom: 1px solid var(--line)` 为标准 `borderTop: 1px solid color-mix(in srgb, var(--line) 40%, transparent)`；
  - 下架 `BackgroundRailPill` 与 `PlanWidget` 冗余的 `separatorBottom` 属性与调用；
  - 确保相邻两行之间在物理上恒定只有一根极淡单层单向顶边线（$40\%$ 透明度），杜绝叠加发黑发重。
- **移除指标嵌套框（去 Box-in-Box，契约 2）**：
  - 移除包裹右侧 diff 增减（`+N −N`）与后台任务指标（耗时、事件数）的多余浅白卡片边框与底色，还原为纯净幽灵流文本（`gap-1.5 font-mono text-[10.5px] tabular-nums`），彻底消除卡内割裂感。

### 2.8 位置组内会话卡片去复读：工作区组补齐隐藏目录行（2026-11-03 · 功能设计遗漏补齐）

- **问题与根因**：
  - 用户报障「移动端工作区内会话卡片重复显示项目名」；
  - 「组内隐藏冗余目录行」（`hideFolder`）最初只规划到**同名项目组 / 聊天组**两类位置组入口；首页后续接入**命名工作区一级位置组**（契约 262 / 04-274）时未把该入口一并纳入 —— `HomePage` 长期以 `hideFolder={g.kind === 'project' || g.kind === 'chat'}` 判定，工作区组恒为「不隐藏」；
  - `SessionCard` 内部另有一层分叉：元信息行按 `(!hideFolder || extraRoots > 0)` 渲染，即多目录场景即便隐藏目录行也照旧保留元信息行 —— 结果是多目录工作区组内逐卡复读「📁 目录名 + 其余目录 `+N` 胶囊」，与组头已承载的「工作区名 + ×N 目录数」重复。
- **改法**：
  - **位置组统一隐藏（`HomePage.tsx`）**：分组视图下 `SessionListRows` 一律下发 `hideFolder`（不再按组类型分流），项目组 / 聊天组 / 工作区组三类位置组行为同构；置顶组（`PinnedGroup`，会话已脱离原分组）与平铺视图不经此路径，`hideFolder` 保持默认 `false`，目录行与元信息行照常呈现。
  - **元信息行与目录行同判据（`SessionCard.tsx`）**：`hideFolder` 为真时整行元信息行（📁 目录名 + `+N` 胶囊 + 行尾时间）不再渲染，不再按 `extraRoots` 分叉。
  - **相对时间统一上提（`SessionCard.tsx`）**：`hideFolder` 为真时相对时间恒定紧随赛马标右侧呈现（`shrink-0 self-center text-[11px] tabular-nums ml-1`），根除「有额外目录时时间掉到第二行、无额外目录时上提」的行位漂移。
- **行为口诀**：**「组内不复读目录，时间恒在标题行；置顶与平铺才见归属」**。
---

## 3. 改动文件清单

- `src/shared/groupExpand.ts`（新增）：双端展开阶梯单一真源（默认 7、停靠点 [7,17,32]、步进 [10,15]、步序映射、文案档位计算）。
- `src/shared/groupExpand.test.ts`（新增）：阶梯单一真源规格单测。
- `mobile/src/components/SessionListRows.tsx`：接入共享阶梯，方案 A 规约步进文案，收起至前 7 条。
- `mobile/src/pages/HomePage.tsx`：大组阶梯展开阶段持久化（`cs.mobile.home.groupSteps`）；分组视图一律下发 `hideFolder`（位置组去复读，见 §2.8）。
- `mobile/src/components/PositionGroupHeader.tsx`：组头组件提取，包含折叠态天体星轨与未读指示。
- `mobile/src/components/SessionCard.tsx`：单目录隐藏、赛马标紧随时间、时间最右贯通对齐；目录行与元信息行同判据隐藏、相对时间恒定上提标题行（见 §2.8）。
- `mobile/src/pages/SessionPage.tsx`：TopRails 独立悬浮 6px 留白、剔除 phantom retry 门控加挂 empty:hidden、输入框 24px 大胶囊、底栏 32px 齐高、发送钮对齐桌面端。
- `mobile/src/components/TurnParts.tsx`：`EditCard` 尺寸（rounded-lg py-1.5）与半透底衬微调。
- `mobile/src/components/SessionToolbar.tsx`：`ContextRing` 笔触与底轨优化。
- `mobile/src/components/BackToBottom.tsx`：悬浮回底按钮毛玻璃与间距微调。
- `mobile/src/i18n/zh.ts` / `en.ts`：手机端占位符文本优化。
- `src/renderer/src/components/sidebar/sidebarModel.ts`：桌面侧栏默认上限接入 `GROUP_VISIBLE_DEFAULT = 7`。
- `src/renderer/src/components/sidebar/SidebarGroups.tsx`：桌面展开尾部按钮接入阶梯停靠点与增量文案。
- `src/renderer/src/i18n/domains/transcript.ts`：桌面 i18n 增加 `sidebarShowMoreSteps` / `sidebarShowMoreRest` 词条。
- `src/renderer/src/components/sidebar/sidebarModel.test.ts`：桌面侧栏默认 7 条断言更新。
- `src/renderer/src/shortcuts.test.ts`：桌面快捷键默认可见 7 条断言更新。
- `mobile/src/pages/HomePage.groupExpansion.test.tsx`（新增）：大组阶梯展开（7→17→32→40）与生命周期记忆单测。
- `mobile/src/pages/HomePage.throttle.test.tsx`：大组限流与活跃会话全量保留单测。
- `mobile/src/components/SessionCard.homeRefine.test.tsx`：会话卡片右对齐与赛马标单测；新增工作区组目录行去复读两例（`hideFolder=true` 无目录名 / 无 `+1` 胶囊，`hideFolder=false` 照常呈现）。
- `mobile/src/components/SessionPage.sessionRefine.test.tsx`：对话页输入框、卡片精修与空壳行条不渲染单测。
- `mobile/src/pages/SessionPage.worktreeBadge.test.tsx`：行条独立悬浮后容器类名断言更新。
- `mobile/src/pages/SessionPage.loadingSend.test.tsx`：发送钮统一 disabled:opacity-30 类名断言更新。

---

## 4. 验证与测试结果

- **定向单元测试**：
  - `src/shared/groupExpand.test.ts`：4/4 通过（阶梯值、步序映射、下一停靠点、文案档位）；
  - `HomePage.groupExpansion.test.tsx`：1/1 通过（真实渲染 7→17→32→40 阶梯跃迁、持久化重载记忆、全展收起）；
  - `HomePage.throttle.test.tsx`：5/5 通过（默认 7 棵限流、活跃会话永不截断）；
  - `sidebarModel.test.ts` / `shortcuts.test.ts`：桌面侧栏默认 7 条断言通过；
  - `SessionPage.sessionRefine.test.tsx` / `TurnParts.edit.test.tsx` / `ChangesStatusPill.test.tsx` 等共 **59 例相关单测全绿**。
- **全量门禁与棘轮**：
  - `npm run typecheck:mobile` 与 `npm run typecheck:tests` 零错误通过；
  - `tsc` web 通过；
  - `node scripts/arch-budget-guard.mjs` 本任务文件零越界；
  - `node scripts/scope-guard.mjs` 声明范围内 100% 封闭，未跑全量（契约 417）。

### 4.1 2026-11-03 补充验证（§2.8 位置组内会话卡片去复读）

- **定向单元测试**：`mobile/src/components/SessionCard.homeRefine.test.tsx` **8/8 通过**（含新增 2 例：多目录工作区会话在 `hideFolder=true` 时断言不出现目录名与 `+1` 胶囊；在 `hideFolder=false` 时断言目录行与 `+1` 胶囊照常呈现）。
- **门禁**：`npm run typecheck:mobile` 零错误通过；`npm run scope:check` 改动面封闭（8 个本任务改动全部在允许面内，含 5 个文档文件）；按契约 417 **未跑全量**。
- **待用户实测**：手机端首页展开一个多目录工作区组，组内每张会话卡片不再出现 📁 目录名与 `+N` 胶囊，相对时间贴在标题行右侧；置顶区与平铺视图仍保留目录行。
