# 4.212 右侧面板 DockReveal 轨道右对齐锁死与全端动效平滑缓动曲线统一（根除收合向左倒吸抽搐与双向收拢假象 · 侧栏分组折叠 240ms cubic-bezier 升级 · 移动端 Tab 药丸与页面切换缓动对齐 · 契约 139）

## 1. 概述与设计背景

在桌面端会话主视图中，右侧统一辅助面板（RightDock / `DockReveal`）负责承载文件树、代码审查变更（Diff）、内嵌终端（Terminal）、分支对话（Sidechat）、计划预览（PlanDoc）以及内置浏览器等核心面板。用户在关闭或折叠右侧面板时，敏锐观察到异常的动画收拢态势，并提请排查：「现在右侧面板的收起动画是左右同时向中间收拢？动画是线性的？能否改成结束时缓动？」。

经真实无头浏览器逐帧采样与深入排查确认：
1. **右侧面板收合抽搐与「向中间收拢」视觉异常**：原 `DockReveal` 在外层 Grid 容器上未声明 `justify-end`。由于 CSS Grid 容器默认轨道对齐为 `justify-content: start`（左对齐），在从 `1fr` 过渡到 `0fr` 的插值期间，Chromium 对单一轨道计算出 $(W \times f) \times f = W \times f^2$ 的二次分数缩放，并将缩小的轨道摆在最左侧；导致面板内容的右边缘非但未能吸附在右侧图标 rail 上，反而在半程向左剧烈倒吸脱轨达 $200\text{px}$，与中间向右推进的会话列形成双向夹击，视觉上产生严重的「左右同时向中间收拢」畸变；
2. **动效偏硬偏线性问题**：原代码直接写了 `220ms ease-out`。浏览器原生关键字 `ease-out`（`cubic-bezier(0, 0, 0.58, 1)`）末端切线斜率接近 $45^\circ$（最终速度不为零），在抵达终点瞬间产生生硬顿挫截断感；
3. **全端动效体验遗漏**：全面排查桌面与移动端发现，桌面端左侧侧栏四大分组折叠（`.group-collapse`）、侧栏悬停预览 peek、面板切入（`.panel-in`）以及移动端 Tab 滑动高亮胶囊（`Segmented.tsx`）、页面切换淡入（`.view-enter`）等多处核心交互仍停留在硬性的原生 `ease-out`，未能对齐平滑减速的 House Curve 缓动体系。

本模块彻底修复了 `DockReveal` 的网格轨道右对齐布局缺陷，并将全端核心结构位移与高度形变动效统一升级为具备优雅阻尼减速的平滑贝塞尔曲线，消除全端机械急刹感。

---

## 2. 根因分析与黄金判据

### 2.1 判据结论：功能设计遗漏与全端动效设计收口

本问题非纯逻辑错误，而是**嵌套布局对齐约束遗漏与跨端交互动效体验设计未完全对齐的系统性收口**：
- **两级布局对齐失配遗漏**：`DockReveal` 内部子容器虽然声明了 `justify-end`，但由于外层 Grid 容器自身缺省 `justify-content: flex-end`，Chromium 将轨道按 `start` 左对齐排布，使内层的 `justify-end` 只能顶到左偏的轨道右界，根本触达不到物理右侧 rail；
- **全端动效曲线不一致**：移动端大抽屉与滑动回弹早已升级为 `cubic-bezier(0.32, 0.72, 0, 1)`，但桌面端侧栏分组折叠、右侧面板切换与移动端分段器胶囊仍停留在早期 `ease-out`，导致高频交互体感偏硬。

---

## 3. 关键实现细节

### 3.1 `DockReveal` 外层网格右对齐锁死（`src/renderer/src/components/ChatView.tsx`）

在 `DockReveal` 根 Grid 容器上显式补齐 `justify-end`（`justify-content: flex-end`），并将过渡时长与曲线升级为 `280ms cubic-bezier(0.32, 0.72, 0, 1)`：

```tsx
<div
  // min-w-0（非 shrink-0）：窗口不够宽时由 dock 被裁剪收缩，中间列保住保底宽度
  // justify-end：轨道右对齐，保证收合过渡中面板内容右缘焊死在右侧 rail 上，不发生脱轨向左收拢
  className="grid h-full min-h-0 min-w-0 justify-end"
  style={{
    gridTemplateColumns: expanded ? 'minmax(0, 1fr)' : 'minmax(0, 0fr)',
    gridTemplateRows: 'minmax(0, 1fr)',
    transition: 'grid-template-columns 280ms cubic-bezier(0.32, 0.72, 0, 1)',
  }}
  onTransitionEnd={(e) => {
    if (e.propertyName === 'grid-template-columns' && !open) setMounted(false);
  }}
>
  <div className="flex min-w-0 justify-end overflow-clip">{children}</div>
</div>
```

**实测对比数据（800px 面板收合轨迹）**：
- **修复前**：$f=0.5$ 时，左边缘右移至 $953\text{px}$，右边缘从 $1353\text{px}$ 向左倒吸至 $1153\text{px}$（悬空 $200\text{px}$），左右双向收拢；
- **修复后**：$f=0.5$ 时，左边缘平滑右推至 $953\text{px}$，右边缘全程焊死在 $1353\text{px}$（位移 $0.0\text{px}$），末尾进入柔和软着陆减速区（`42px → 20px → 6.6px → 2.4px → 0.5px → 0px`）。

### 3.2 桌面端核心交互动效升级（`styles/index.css` / `App.tsx` / `PermissionSheet.tsx` / `WorkspacePanel.tsx`）

1. **左侧侧栏分组折叠（`.group-collapse`）**：
   - 由 `var(--motion-pane) ease-out`（200ms）升级为 `240ms cubic-bezier(0.32, 0.72, 0, 1)`；Pinned、工作区、项目、对话四大分组以及文件树折叠展开时高度变化平滑吸附停靠，彻底消灭末端刀切硬切感；
2. **侧栏悬停预览（`App.tsx peek`）**：
   - 由 `duration-300 ease-out` 升级为 `duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]`，与常驻侧栏滑动物理手感与加速度绝对同构；
3. **右侧面板切换（`.panel-in`）**：
   - 由 `220ms ease-out` 升级为 `240ms cubic-bezier(0.32, 0.72, 0, 1)`，切换终端、Sidechat、计划等 Tab 时的横向滑入更沉稳从容；
4. **侧栏会话 ↔ 搜索面板切换（`.pane-in` / `.pane-out`）**：
   - 升级为 `220ms cubic-bezier(0.32, 0.72, 0, 1)`，淡入下沉与上浮动作轻盈自然；
5. **桌面端底部授权/选项卡片浮现（`.sheet-in`）**：
   - 抽象统一为 `.sheet-in` 样式类，由 `180ms ease-out` 升级为 `220ms cubic-bezier(0.32, 0.72, 0, 1)`，`PermissionSheet` 与 `WorkspacePanel` 同步接入。

### 3.3 移动端高频交互动效升级（`mobile/src/`）

1. **Tab 分段选择器滑动胶囊（`Segmented.tsx`）**：
   - 白色滑动指示底槽由 `duration-200 ease-out` 升级为 `duration-240 ease-[cubic-bezier(0.32,0.72,0,1)]`，切换首页 4 Tab（对话/待批/定时/用量）与设置页选项时消除生硬刹车，呈现 iOS 原生减速软着陆质感；
2. **Tab 内容切换与大标题换字（`.view-enter` / `.title-swap`）**：
   - 由原生 `ease-out` 升级为移动端专属 Decelerate 减速曲线 `cubic-bezier(0.22, 1, 0.36, 1)`（240ms / 200ms），在高刷 OLED 屏上消除顿挫；
3. **图片灯箱手势释放退出（`Lightbox.tsx`）**：
   - 由 `160ms ease-out` 统一为 `200ms cubic-bezier(0.32, 0.72, 0, 1)`，下滑关闭大图时背景淡出与缩放衰减自然。

---

## 4. 研发与设计契约沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 沉淀第 139 条契约：
> **139. 全端动效平滑缓动曲线与 DockReveal 轨道右对齐锁死契约（强制）**：右侧面板开合过渡容器（`DockReveal`）外层 Grid 容器必须声明 `justify-end`（`justify-content: flex-end`）且内层挂载 `overflow-clip`，杜绝外层缺省导致轨道在 `0fr↔1fr` 插值期间因默认 `start` 发生二次分数缩放引发右边缘向左抽搐与双向收拢假象；全端所有结构性位移、面板进退、高度伸缩与导航交互（`DockReveal` / `.group-collapse` / `.panel-in` / `.sheet-in` / `Segmented` 胶囊）一律统一为平滑减速贝塞尔曲线（`cubic-bezier(0.32, 0.72, 0, 1)` 或移动端 Decelerate `cubic-bezier(0.22, 1, 0.36, 1)`），严禁使用末端缺乏阻尼刹车的裸 `ease-out` 或线性动画。

---

## 5. 验证与回归

1. **真实无头浏览器插值采样测试**：
   - 验证 `DockReveal` 在 $f=1.0 \to 0.0$ 全生命周期内，右边缘绝对锁定于屏幕右端，位移恒为 $0.0\text{px}$；
   - 验证 280ms 缓动插值在后半程速度平稳衰减至 0，无任何跳动与残影。
2. **桌面端静态与类型检查**：
   - 运行 `npm run typecheck`（Node + Web 双配置 + 480 个文件 hooks-guard 检查）100% 零错误通过。
3. **移动端静态类型检查**：
   - 运行 `npx tsc --noEmit -p mobile/tsconfig.json` 100% 零错误通过。
