# 4.278 桌面端工作区悬浮目录列表可交互滚动与 Tip 浮层 hover 桥接体系（Tip 接入 opt-in interactive 模式 · 突破 pointer-events: none · 180ms 间隙穿越宽限期 · 浮层内滚轮不误收 · calcPosition 主轴二次视口夹紧与 --tip-avail-h 自适应可用高下发 · 工作区目录列表溢出自适应滚动）

## 1. 用户诉求与设计根因

用户反馈并附实拍截图：
> 「workspace里项目很多时需要能滚动菜单， 现在没有滚动， 而且鼠标离开workspace标题弹框就收起了」

截图显示工作区「项目组 ×15」包含 15 个项目目录，鼠标悬停在标题上弹出目录窥探浮层（`WorkspaceFoldersTip`），但：
1. 浮层内只有前几个目录露出，第 6 个目录「kimi-code-desktop」露出半截即被切断，下方剩余 9 个目录完全看不见也滚不到；
2. 用户试图把鼠标从工作区标题向下移动到浮层里去滚动查看时，鼠标刚离开标题，浮层瞬间关闭消失。

### 根因分析：单向被动提示与内容型浮层交互能力的设计遗漏

1. **Tooltip 基础组件被动只读设计局限（`Tip.tsx`）**：
   - 早期 `Tip` 组件按「轻量单行/短文本只读提示」设计，门户挂载节点写死 `pointerEvents: 'none'`，导致浮层完全不接收鼠标命中、手势和滚轮事件，内部即便有 `overflow-y-auto` 容器，滚轮事件也会穿透到底层页面；
   - 触发元素（工作区标题按钮）触发 `pointerleave` 时无任何缓冲宽限直接调用 `hide()`。触发元素与浮层之间存在 4px 物理间隙（`GAP = 4`），鼠标从标题移向浮层必然先经过该间隙，指针刚出标题按钮即被判定为离开，浮层直接进入 100ms 离场动画卸载，用户根本来不及将光标移入浮层。
2. **滚动销毁与重锚状态机误杀**：
   - `Tip` 在 `window` 上监听了 `scroll` 事件。在旧实现中，用户如果尝试在浮层上滚动，一旦触发微小页面位移或滚轮事件，`onDismiss` 判定指针不在触发元素上便强制收起浮层（`hideImmediate()`），把正在阅读或滚动的用户强行踢出。
3. **主轴坐标越界与视口可用高度缺失**：
   - `WorkspaceFoldersTip` 内部容器旧写法固定为 `max-h-60`（15rem / 240px），未感知视口剩余空间；
   - `calcPosition` 仅在超出视口时进行 `top ↔ bottom` 简单的翻转，但在窗口较矮（如窗口高度 ≤ 600px）或触发元素靠近视口边缘时，翻转后浮层仍会大面积探出视口外。落在屏幕之外的列表行既看不见也滚不到。

**判据：功能设计遗漏** —— 系统设计了支持多根目录的 Workspace 功能，并提供了悬浮窥探完整物理路径的 `WorkspaceFoldersTip`，但底层通用 `Tip` 基础设施仅规划了被动非交互提示，遗漏了「内容型长列表浮层」所需的 hover 桥接、指针接管、内部滚动豁免与视口可用空间计算能力。

---

## 2. 核心决策与落地方案

### ① `Tip` 组件扩充 `interactive` 模式（opt-in 渐进开启，零破坏存量）
在 `src/renderer/src/components/Tip.tsx` 中新增可选参数 `interactive?: boolean`（默认 `false`）：
- **存量 60+ 处普通 Tooltip 保持默认 `false`**：继续维持 `pointer-events: none` 绝对不拦截底层点击，杜绝任何历史交互回归；
- **开启 `interactive: true` 时**：
  1. **指针接管**：浮层样式声明 `pointerEvents: leaving ? 'none' : interactive ? 'auto' : 'none'`，展开时正常接收滚轮与点击，离场动画期间自动放行防误挡底层操作；
  2. **180ms 间隙穿越宽限（`PANEL_GRACE = 180`）**：当指针离开触发元素时，若开启 `interactive`，启动 180ms 宽限定时器；若在此窗口期内指针移入浮层（`panelHoveredRef = true`），立即撤销收起定时器保持常驻；指针从浮层内部移出时方执行真正收起；
  3. **浮层内部滚动事件豁免**：在 `window` scroll 监听中，通过 `pointerInsidePanel()` 与 `tip.contains(e.target)` 精准区分「浮层内部滚轮滚动」与「外部页面滚动」，浮层自身内部滚动不触发关闭、不触发重锚（防止内容在鼠标下位移导致闪退），外部页面滚动则继续保持重锚追踪。

### ② `calcPosition` 主轴二次视口夹紧与 `--tip-avail-h` 可用高度下发
在 `calcPosition` 几何计算中：
- 主轴方向增加 `Math.min(Math.max(pos.top, EDGE_PAD), Math.max(EDGE_PAD, vh - EDGE_PAD - tipH))` 严格二次夹紧，即使浮层超高也死守在视口边缘内部；
- 依据理论锚点计算到视口边缘的可用高度：
  ```ts
  const availH = Math.max(
    MIN_AVAIL_H,
    isHoriz
      ? actualSide === 'bottom'
        ? vh - EDGE_PAD - (triggerRect.bottom + total)
        : triggerRect.top - total - EDGE_PAD
      : vh - 2 * EDGE_PAD,
  );
  ```
  （保底 `MIN_AVAIL_H = 120px`，不含自身尺寸避免收缩死循环）；
- 在浮层 portal 根节点通过 CSS 变量 `--tip-avail-h` 实时下发给子组件消费。

### ③ `Sidebar.tsx` 工作区目录窥探卡片接入
在 `src/renderer/src/components/Sidebar.tsx` 中：
- `WorkspaceGroup` 的 `Tip` 调用显式开启 `interactive`；
- `WorkspaceFoldersTip` 内部容器将死板的 `max-h-60` 升级为动态双上界：
  ```tsx
  style={{ maxHeight: 'min(15rem, calc(var(--tip-avail-h, 15rem) - 16px))' }}
  ```
  配合 `divide-y divide-line/25 overflow-y-auto overscroll-contain pr-0.5 scroll-quiet`：
  - 设计上限为 15rem（240px，最多舒适展示约 5~6 项）；
  - 当窗口较矮或位于屏幕边缘时，自适应收窄至视口可用高扣除 16px 留白；
  - 超过高度的目录自动开启原生平滑静默滚动条（`scroll-quiet`），`overscroll-contain` 杜绝滚动穿透到侧栏列表。

---

## 3. 验证与研发规范

1. **测试驱动与可失败性反例自检（契约 203 / 205）**：
   - `src/renderer/src/components/Tip.test.tsx` 补充 5 项功能规格单测（interactive pointer-events 切换、默认非 interactive 保持 none、指针离开触发元素进入浮层不收起、浮层内部滚动不误收、超高浮层主轴夹紧）；
   - 执行契约 203 可失败性反例自检（故意撤销 pointer-events auto、撤销 180ms 宽限、撤销主轴夹紧，对应单测精准报错 3 处与 1 处，还原后全绿）；
   - `src/renderer/src/components/Sidebar.grouping.test.tsx` 补充超多目录（24 个目录）自适应滚动容器测试；
2. **真实 Chromium 离屏探针实测（`scripts/_ws-tip-probe.cjs`）**：
   - 通过真实 Electron 离屏渲染与真实 Tailwind 编译产物，经 CDP `Input.dispatchMouseEvent` 仿真合成鼠标指针从标题移入浮层并连续分发 6 次 `mouseWheel`（deltaY=120）：
     - 浮层接管指针（`pointer-events: auto`）；
     - 浮层完整落在视口内（`top=47.0 bottom=301.0 vh=520`）；
     - 指针移入浮层后保持展开（`visible=true`）；
     - 内部滚轮成功驱动 `scrollTop` 改变（`before=0 after=543`）；
     - 浮层锚点几何未漂移；
     - 移出浮层后自然收起；
     - 在 300px 矮视口 + 贴近底部场景下，浮层上界正确生效，全部 10 项断言 PASS；
3. **工程门禁**：
   - `npm run typecheck:web`（含 `hooks-guard` / `check-reuse` / `ui-guard`）全绿；
   - 渲染层全量测试 138 个测试套件 / 927 项单测全绿；
4. **规范沉淀**：
   - `AGENTS.md` 沉淀契约 254「内容型悬浮浮层可交互接管与视口自适应内部滚动契约（强制）」，并在 Tooltip 规范节补充 interactive 浮层准入与行为规则。
