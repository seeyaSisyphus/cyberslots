# 4.238 移动端底部栏常驻用量图标与桌面端同构对齐 · CircleGauge 图标统一 · 设置左侧常驻布局 · 点击直达用量统计抽屉 · 互斥关闭状态机 · 更多菜单冗余用量入口移除 · 契约 186

> 对应源码：`mobile/src/App.tsx`、`mobile/src/App.bottomBar.test.tsx`、`mobile/src/components/HomeMoreMenu.tsx`、`mobile/src/components/HomeMoreMenu.test.tsx`、`AGENTS.md`

---

### 一、背景与问题根因

#### 1. 用户诉求与现有交互痛点
用户在使用手机端（`mobile/` PWA）时提出明确布局与交互优化诉求：
1. 「移动端左下角把用量图标常驻底部栏，在设置左边，图标和桌面尽量一致」；
2. 「这是右侧更多的弹出菜单里就不需要用量入口了」。

#### 2. 现状与根因剖析
此前移动端首页（`HomePage` / `App.tsx`）底部导航栏与桌面端在用量与设置布局上存在多项设计断层与体验割裂：
1. **入口深度过大（高频功能被深折叠）**：
   桌面端（`Sidebar.tsx`）左下角常驻展示「今日用量入口（`UsageQuickButton`）+ 设置齿轮（`GearMenu`）」双图标；而在移动端，底部栏左侧仅放置了单一的四宫格按钮（`LayoutGrid`），点击后呼出浮层菜单（`HomeMoreMenu`），用户每次查看 Token 消耗与费用必须经过二级菜单点击，操作路径冗长。
2. **图标语义与桌面端严重脱节**：
   桌面端侧栏用量入口统一采用圆形仪表盘图标（`<CircleGauge size={15} />`，代码注释明确标注「比折线图更能传达用量/额度语义」）；而移动端此前在更多菜单内使用了柱状图图标（`<BarChart2 size={15} />`），底栏按钮则使用了应用抽屉网格图标（`<LayoutGrid />`），跨端视觉语言完全撕裂。
3. **常驻后缺乏去重收口**：
   用量图标常驻底栏后，若浮层菜单内继续保留「用量与统计」项，不仅造成同一页面内存在功能完全重复的双入口，且挤占了原本紧凑的移动端弹出菜单垂直空间。

---

### 二、架构设计与核心原则

#### 1. 桌面端视觉与拓扑绝对同构（Desktop Parity）
- **左用量、右设置**：对齐桌面侧栏左下角 `[UsageQuickButton] [GearMenu]` 顺序，移动端底栏左侧同样采用 `[用量按钮 (CircleGauge)] [设置按钮 (Settings)]` 双常驻排列。
- **图标与规格同源**：统一采用 `lucide-react` 的 `<CircleGauge size={15} />` 与 `<Settings size={15} />`，双按钮均采用 `h-8 w-8 rounded-full` 统一微圆钮，保持 8px（`gap-2`）舒适触控间距。

#### 2. 状态机互斥联动（Mutual Exclusion）
- 点击用量按钮打开全屏用量统计抽屉（`UsageSheet`）时，若更多菜单（`HomeMoreMenu`）处于打开状态，原子同步触发 `handleCloseMore()` 关闭菜单。
- 点击设置按钮打开更多菜单时，若用量抽屉处于打开状态，原子触发 `setUsageOpen(false)` 收起抽屉，杜绝双层浮层堆叠冲突。

#### 3. 菜单纯净化收口（Single Responsibility）
- 随着用量提升至底栏常驻一等入口，更多菜单（`HomeMoreMenu`）彻底剔除「用量与统计」按钮及对应 `onOpenUsage` 属性。
- 菜单精简聚焦于「⚙️ 系统设置」、「📦 已归档会话」、「⏱️ 自动任务」三项基础管理工具，消除信息过载与重复认知。

---

### 三、核心实现落地

#### 1. 底部栏左下角常驻双入口（`mobile/src/App.tsx`）
重构底部导航栏左侧容器，将单一 `LayoutGrid` 升级为 `CircleGauge` + `Settings` 双入口：
```tsx
<div className="flex items-center gap-2">
  {/* 用量入口常驻底部栏，在设置左侧 — 点击直接唤出用量统计抽屉（对齐桌面侧栏左下角布局与 CircleGauge 图标） */}
  <button
    type="button"
    onClick={() => {
      haptics.impact('light');
      if (moreOpen) handleCloseMore();
      setUsageOpen((v) => !v);
    }}
    className="flex h-8 w-8 items-center justify-center rounded-full transition-all duration-150 active:scale-90"
    style={{
      color: usageOpen ? 'var(--accent)' : 'var(--ink-soft)',
      background: usageOpen ? 'var(--accent-soft)' : 'color-mix(in srgb, var(--bg-panel) 75%, transparent)',
      border: '1px solid color-mix(in srgb, var(--line) 30%, transparent)',
    }}
    aria-label={t('tabUsage')}
    aria-expanded={usageOpen}
    title={t('tabUsage')}
  >
    <CircleGauge size={15} className="shrink-0" />
  </button>
  <button
    type="button"
    onClick={() => {
      haptics.impact('light');
      if (usageOpen) setUsageOpen(false);
      handleToggleMore();
    }}
    className="flex h-8 w-8 items-center justify-center rounded-full transition-all duration-150 active:scale-90"
    style={{
      color: moreOpen ? 'var(--accent)' : 'var(--ink-soft)',
      background: moreOpen ? 'var(--accent-soft)' : 'color-mix(in srgb, var(--bg-panel) 75%, transparent)',
      border: '1px solid color-mix(in srgb, var(--line) 30%, transparent)',
    }}
    aria-label={t('navSettings')}
    aria-expanded={moreOpen}
    title={t('navSettings')}
  >
    <Settings size={15} className="shrink-0" />
  </button>
</div>
```

#### 2. 弹出菜单冗余入口移除（`mobile/src/components/HomeMoreMenu.tsx`）
- 从 `Props` 中删除 `onOpenUsage: () => void;`；
- 移除组件内部的 `BarChart2` 用量按钮，组件内部仅保留设置、归档与自动任务三项，并移除不再需要的 `BarChart2` 图标导入。

#### 3. 调用端属性清理（`mobile/src/App.tsx`）
- `<HomeMoreMenu />` 移除无用的 `onOpenUsage` 属性透传。

---

### 四、研发与设计规范沉淀

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】新增第 186 条强制契约：
> 186. **移动端底部栏常驻用量与设置双入口同构契约（强制）**：移动端首页底部栏左下角常驻渲染用量与设置两颗圆形按钮（`flex items-center gap-2`，用量在设置左侧），图标统一采用 `CircleGauge` 与 `Settings`（`size={15}`），与桌面端侧栏左下角（`UsageQuickButton` 与 `GearMenu`）绝对同构；点击用量直达全屏用量抽屉（`UsageSheet`），点击设置直达更多管理抽屉（`HomeMoreMenu`），双抽屉严格维持互斥关闭状态机；更多抽屉内彻底移除重复冗余的用量入口，保持菜单紧凑纯净。

---

### 五、验证结果

1. **自动化单元测试**：
   - 新增 `mobile/src/App.bottomBar.test.tsx`（3 项测试全绿，覆盖双按钮常驻渲染、相对顺序、`CircleGauge` / `Settings` 图标断言、点击抽屉呼出及互斥状态机）；
   - 更新 `mobile/src/components/HomeMoreMenu.test.tsx`（2 项测试全绿，断言更多菜单不再包含用量入口）；
   - 执行 `npx vitest run mobile/src/App.bottomBar.test.tsx mobile/src/components/HomeMoreMenu.test.tsx`（5/5 PASS）。
2. **静态类型与构建检查**：
   - `tsc --noEmit -p mobile/tsconfig.json` 零错误通过；
   - `npm run build --prefix mobile` PWA 生产打包全量通过；
   - `npm run typecheck`（Node + Web 双配置 + 483 个 hooks-guard 守卫）零错误通过。
