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

### 2.1 首页大组限流与两步加速全展（`sliceSessionTreeRows`）

- **默认展示 10 棵根树（对齐桌面 `GROUP_VISIBLE_LIMIT = 10`）**：
  大组展开时初始默认渲染前 10 棵树，避免一次性排版数十屏历史会话。
- **运行中会话绝对豁免权（核心契约）**：
  任何包含 `running`、`awaiting`、`dispatching` 或赛马在途会话的树，**强制全量展示，绝不受限流截断影响**。
- **两步加速全展（Two-Step Accelerated Reveal）**：
  - 第 1 次点按：上限跃迁至 25 棵树（多展开 15 条，满足快速查看更多近期会话需求）；
  - 第 2 次点按：**无论还剩多少条，一键全部展开**（`limit = Infinity`）；
  - 全展后露出「`收起至前 10 条 ^`」，点击瞬间折回；折叠组头时自动复位。

### 2.2 组头与会话卡片降噪

- **`PositionGroupHeader` 态势化**：
  - 提取为独立表现组件 `PositionGroupHeader.tsx`，大幅为 `HomePage.tsx` 减重；
  - 折叠态当组内存在活跃会话时挂载 `PlanetOrbit` 天体星轨动效并将图标点亮为品牌金；
  - 存在待决策（`awaiting`）或未读会话时，在组头会话计数右侧点亮琥珀/金色指示微标，根除折叠“盲盒”。
- **`SessionCard` 去重与右对齐贯通**：
  - 单目录工作区或普通对话隐藏冗余的父目录行（`hideFolder`）；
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

---

## 3. 改动文件清单

- `mobile/src/pages/HomePage.tsx`：大组阶梯限流状态接入、触底遮罩联动。
- `mobile/src/components/PositionGroupHeader.tsx`（新增）：提取组头组件，包含折叠态天体星轨与未读指示。
- `mobile/src/components/SessionListRows.tsx`（新增）：大组会话树限流切片纯函数与阶梯步进控制器。
- `mobile/src/components/SessionCard.tsx`：单目录隐藏、赛马标紧随时间、时间最右贯通对齐。
- `mobile/src/pages/SessionPage.tsx`：TopRails 独立悬浮、输入框 24px 大胶囊、底栏 32px 齐高、发送钮对齐桌面端。
- `mobile/src/components/TurnParts.tsx`：`EditCard` 尺寸与半透底衬微调。
- `mobile/src/components/SessionToolbar.tsx`：`ContextRing` 笔触与底轨优化。
- `mobile/src/components/BackToBottom.tsx`：悬浮回底按钮毛玻璃与间距微调。
- `mobile/src/i18n/zh.ts` / `en.ts`：手机端占位符文本优化。
- `mobile/src/pages/HomePage.throttle.test.tsx`（新增）：大组限流与活跃会话全量保留单测。
- `mobile/src/components/SessionCard.homeRefine.test.tsx`（新增）：会话卡片右对齐与赛马标单测。
- `mobile/src/components/SessionPage.sessionRefine.test.tsx`（新增）：对话页输入框与卡片精修单测。

---

## 4. 验证与测试结果

- **定向单元测试**：
  - `HomePage.throttle.test.tsx`：6/6 通过（含默认 10 棵、25 棵跃迁、点两次全展、活跃会话永不截断）；
  - `SessionCard.homeRefine.test.tsx`：6/6 通过（含时间最右贯通对齐、赛马标紧挨时间左侧）；
  - `SessionPage.sessionRefine.test.tsx`：4/4 通过（含 EditCard 轻量减重、ContextRing 闭合底轨、发送钮同构、以及无真实行条时严禁挂载 TopRails 容器）；
  - `TurnParts.edit.test.tsx`：10/10 通过；
  - `ChangesStatusPill.test.tsx` / `SwipeRail.test.tsx` 等共 **50 例相关单测全绿**。
- **全量门禁与棘轮**：
  - `npm run typecheck`（node + web + mobile + tests）全部通过；
  - `node scripts/arch-budget-guard.mjs` 零违规通过（`SessionPage.tsx` 分支与字节数双降）；
  - `node scripts/scope-guard.mjs` 声明范围内 100% 封闭，未跑全量（契约 417）。
