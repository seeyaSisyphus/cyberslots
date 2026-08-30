# 04-106 · 移动端 Header/Footer 去线悬浮 · 滑动高亮胶囊动效 · Composer 幽灵标签与入队触感

> **模块**：移动端（PWA `mobile/`） / 布局视觉系统 / 交互动效体系  
> **归属**：[04-53 移动端 PWA 远程控制](04-53-mobile-pwa-remote-control.md) · [04-79 移动端全场景进离场动效](04-79-mobile-transitions-and-queue-parity.md) · [04-100 Composer 控件自适应](04-100-mobile-composer-singleline-and-latency-grading.md)  
> **日期**：2026-08-29  
> **状态**：已落地（as-built）

---

## 1. 背景与用户诉求

用户在移动端 PWA（`mobile/`）实际操作与视觉体验中提出三项核心改进：
1. **Header 与 Footer 分隔线审美优化**：咨询「你觉得顶部 header 和 footer 应该有分隔线吗，有更好的设计吗」—— 此前 Header 下方与 Footer 上方横拉了一条满宽 100% 的 `border: 1px solid var(--line)` 硬实线，在深色黑金模式下像铁丝一样将屏幕纵向割裂，破坏了卡片流的通透沉浸感；
2. **Tab 切换胶囊平移动效**：用户提请「几个胶囊选项，点击时应该也像桌面端一样有胶囊移动的动效？」—— 此前首页 5 个 Tab（会话 / 审批 / 通知 / 定时 / 用量）点击切换时背景色瞬间硬切，缺失桌面端分段选择器（Segmented）的优雅平滑滑动动效；
3. **输入栏控件拥挤与无边框设计（方案 A）**：用户咨询「输入框里模型名和思考深度需要加边框吗？怎样能让这个有限的空间不显得拥挤呢，说你的设计」，并在方案决策中明确拍板「方案A」—— 此前输入卡片内部的模型名与思考深度各自套了一层带 `border` 的独立小圆角面板（Box-in-Box），视觉杂乱碎片化且侵占了手机窄屏极度宝贵的横向排版宽度（导致 `gemini-3.7-flash` 等长模型名极易被截断）；同时提请「消息发送到等待队列也要像桌面端一样有动画效果」。

---

## 2. 根因分析与黄金判据

- **根因分析**：
  1. **Header/Footer 去硬线与毛玻璃悬浮**：此前移动端直接沿用了早期粗糙的 CSS 边框分割线思维，未将顶部 Header 与底部 Footer 抽象为独立分层的毛玻璃悬浮容器（`backdrop-filter: blur(16px)`）；
  2. **Tab 分段底槽与高亮胶囊滑动机制缺失**：此前 Tab 列表仅是平铺的按钮组，各按钮独立计算自身背景色，未建立父级内嵌底槽（Segmented Track）与测量绝对定位指示器（Pill Indicator）的动态布局体系；
  3. **Composer 控件层级嵌套过重（Box-in-Box 灾难）**：输入框卡片本体已有圆角边框外壳，内部子控件再套小圆角边框导致多层硬边框嵌套，内边距与边框白白消耗了横向可用空间；
  4. **入队按钮触感反馈缺失**：入队（时钟）按钮缺少按下弹性缩放（`active:scale-90`），与 TopRails 发送队列升起（`rail-in`）、头部高光（`queue-bump`）、新行滑入（`queue-row-in`）的动效衔接不够灵动。
- **黄金判据**：属于**移动端视觉系统去硬线化、Tab 动效跨端同构、以及 Composer 空间自适应设计遗漏收口**，必须作为完整功能特性记入文档体系。

---

## 3. 落地设计与实现细节

### 3.1 顶部 Header 悬浮与分段底槽（Segmented Track）

在 `mobile/src/pages/HomePage.tsx` 中：
1. **移除生硬底线**：移除原 Tab 栏下方的 `borderBottom: '1px solid var(--line)'`；
2. **毛玻璃悬浮层级**：Header 整体（Logo 标题 + Tab 栏）统一封装为 `shrink-0 sticky top-0 z-20` 悬浮容器，搭载 `backdrop-filter: blur(16px)` 与 92% 页面主底色混合，卡片内容向上滚动时自然从 Header 底下滑过；
3. **分段底槽（Segmented Track）**：5 个 Tab 整体收纳于圆角内嵌底槽（`rounded-xl p-1`，底色 `color-mix(in srgb, var(--bg-panel) 82%, var(--bg))` + 半透明微边框）。

```tsx
<div
  className="shrink-0 select-none"
  style={{
    background: 'color-mix(in srgb, var(--bg) 92%, transparent)',
    backdropFilter: 'blur(16px)',
    WebkitBackdropFilter: 'blur(16px)',
  }}
>
  {/* Logo 标题行 */}
  <div className="flex items-center px-4 pb-0.5 pt-3">...</div>

  {/* Tab 栏：内嵌分段式底槽 + 滑动高亮胶囊动效 */}
  <div className="px-4 pb-2 pt-1.5">
    <div className="relative flex items-center gap-0.5 rounded-xl p-1" style={{ ... }}>
      {pill && (
        <div
          className="pointer-events-none absolute rounded-lg transition-all duration-200 ease-out"
          style={{ left: pill.left, top: pill.top, width: pill.width, height: pill.height, background: 'var(--bg-active)', boxShadow: '0 1px 3px rgba(0,0,0,.16)' }}
        />
      )}
      {TAB_KEYS.map((tb) => ...)}
    </div>
  </div>
</div>
```

---

### 3.2 Tab 滑动高亮胶囊动效（Sliding Pill Animation）

在 `mobile/src/pages/HomePage.tsx` 中：
1. **几何测量与响应式监听**：通过 `useLayoutEffect` 与 `tabRefs` 精准测量激活 Tab 的几何位置（`offsetLeft`、`offsetTop`、`offsetWidth`、`offsetHeight`），并注册 `window resize` 监听确保旋转屏幕/分屏时实时贴合；
2. **平滑平移动效**：高亮层 `pill` 赋予 `transition-all duration-200 ease-out` 弹性平移曲线，点击切换 Tab 时胶囊从旧位置平滑滑动到新位置；
3. **分层与触控**：Tab 按钮使用 `relative z-10` 浮于胶囊上方，文字颜色柔和过渡，并伴随 `active:scale-[0.97]` 触感按压。

---

### 3.3 底部 Footer 毛玻璃与双端微胶囊

在 `mobile/src/App.tsx` 与 `mobile/src/components/ConnIndicator.tsx` 中：
1. **移除满宽实线**：移除底栏 `border-top: 1px solid var(--line)`；
2. **毛玻璃底栏 + 极细高光微边**：底栏采用 `backdrop-filter: blur(16px)` 半透明底（`color-mix` 92% 主底色），顶部附带极淡微光（`borderTop: 1px solid color-mix(var(--line) 40%, transparent)`）；
3. **左侧「⚙ 设置」微胶囊**：升级为带齿轮 SVG 图标的圆角微胶囊按钮（`px-2.5 py-1 rounded-lg`），提供 `active:scale-95` 触控反馈；
4. **右侧「● 已连接 · Nms」微胶囊**：`ConnIndicator` 同步为同等高度、圆角与内边距的微胶囊结构，与左侧「设置」形成对称平衡的底栏双微胶囊呼应。

---

### 3.4 Composer 幽灵无框轻量标签态（方案 A）与排队触感动效

在 `mobile/src/components/SessionToolbar.tsx` 与 `mobile/src/pages/SessionPage.tsx` 中：
1. **消除 Box-in-Box 硬边框**：彻底移除 `ModelPicker` 与 `EffortPicker` 的 `border border-line bg-bg-panel shadow-sm` 物理硬边框；
2. **纯净幽灵标签态**：呈现为极简的 `text-[11.5px] font-medium text-ink-soft`，右侧统一配以精致淡雅的 `10px` SVG 向下微箭头；仅在按压时浮现 `active:bg-bg-hover` 微底色与 `active:scale-95` 缩放反馈；
3. **排版净宽释放**：可用横向净空间提升 20% 以上，长模型名（如 `gemini-3.7-flash`）可完整展示不再被提前截断；
4. **＋ 菜单与引擎图标对称**：左侧 `＋` 号按钮升级为 `h-7 w-7` 方圆钮，与引擎图标等高对称；
5. **入队触感与动效闭环**：发送/排队按钮赋予 `transition-all duration-150 active:scale-90` 弹性回弹，与 TopRails 的 `rail-in`、`queue-bump` 与 `queue-row-in` 动画紧密协同。

---

## 4. 涉及文件清单

- `mobile/src/pages/HomePage.tsx`：Header 毛玻璃悬浮、Tab 分段底槽与滑动胶囊动效；
- `mobile/src/App.tsx`：Footer 移除实线、毛玻璃悬浮底栏与「设置」微胶囊升级；
- `mobile/src/components/ConnIndicator.tsx`：已连接延迟指示器微胶囊结构升级；
- `mobile/src/components/SessionToolbar.tsx`：ModelPicker 与 EffortPicker 幽灵无框轻量触发器重塑；
- `mobile/src/pages/SessionPage.tsx`：Composer 底栏布局对齐、＋ 号按钮等高对称与发送按钮弹性触感；
- `AGENTS.md`：在「移动端无硬线/无生硬嵌套框一体化规范（强制）」中沉淀第 14 条规则。

---

## 5. 验证结果

1. **编译与类型检查**：
   - 根工程 `npm run typecheck`（Node + Web 双配置）零错误通过；
   - 移动端 `npm --prefix mobile run build` 产物打包零错误通过；
2. **测试套件**：
   - 运行 `npm test`，全量 123 个测试套件（1223 个用例）全部绿灯 PASS。
