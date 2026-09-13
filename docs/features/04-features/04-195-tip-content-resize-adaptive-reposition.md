# 4.195 Tip 悬浮组件内容尺寸变化自适应重定位（二段确认文案动态切换 · useLayoutEffect 绘制前重算锚定 · 坐标防抖阻断重渲染循环）

## 1. 业务背景与用户诉求

在 CyberSlots 桌面端界面交互中，大量操作控件与按钮采用了「二段安全确认」机制以防止高危误触。典型代表如 `ConfirmTrashButton`（定时任务删除、会话删除等）：
1. 初始状态：鼠标悬停在垃圾桶图标上，浮出 Tooltip 提示「删除」（极简 2 个字符）；
2. 点击第一段：按钮进入就地武装确认态，提示文案动态变为「再点击一次停止任务并删除」（13 个中文字符，内容变长数倍），并启动 3 秒倒计时自动复位；
3. 倒计时结束：文案平滑自动复位回「删除」。

在此交互过程中，用户鼠标始终保持停留在按钮上方，外层包裹的 `<Tip content={...}>` 始终保持在屏幕可见态（`visible === true`）。然而在实际操作中，用户遇到了显著的视觉漂移与排版异常痛点：
- **Tip 尺寸突变后坐标未同步**：当文案从 2 字扩充至 13 字时，浮层 DOM 宽度暴增，但由于定位逻辑未被触发，Tip 仍然沿用旧的 2 字时测量的几何坐标（`pos.left` / `pos.top`）；
- **浮层与箭头严重脱节悬空**：较宽的浮层依然定格在原先狭窄的锚点偏左位置，导致 Tooltip 气泡指示箭头无法居中对齐按钮中心，甚至在边界处被截断或飘在宿主按钮之外；
- **复位后二次错位**：3 秒后文案恢复为短文案「删除」，浮层变窄却依然残留长文案时的坐标，产生二次漂移。

---

## 2. 根因剖析与功能设计遗漏

深入分析 `src/renderer/src/components/Tip.tsx` 的生命周期与定位状态机，确认该问题属于**悬浮提示组件动态内容响应能力的功能设计遗漏**：

### 2.1 原定位机制仅感知显隐与窗口事件
- `Tip.tsx` 此前仅在以下场景触发 `calcPosition` 测量定位：
  1. `visible` 从 false 变为 true 瞬间（经 `delay` 定时器触发并由 `evaluatePosition` 异步排入 `requestAnimationFrame`）；
  2. `window` 全局派发的 `scroll` 与 `resize` 事件。
- 系统设计完全遗漏了**浮层在持续可见（`visible === true`）期间，`content` 属性发生动态变更**的情形。

### 2.2 坐标引用与 React 重渲染死循环陷阱
- 简单的在 `useEffect` 中监听 `content` 变化并无脑调用 `setPos(calcPosition(...))` 会引发恶性死循环：
  - `calcPosition` 返回的是一个字面量对象字面量 `{ top, left, actualSide, arrowLeft, arrowTop }`；
  - 每次计算都会生成新的对象引用；
  - 若每次无条件 `setPos(newObj)`，会导致组件重新渲染（Re-render），而重渲染又可能再次触发副作用，导致死循环或界面持续颤抖。

---

## 3. 核心落地细节

针对上述设计遗漏，在 `src/renderer/src/components/Tip.tsx` 中引入了绘制前自适应重定位与坐标防抖机制：

### 3.1 `useLayoutEffect` 绘制前同步重算锚定（`Tip.tsx`）
1. **监听动态属性**：
   - 监听 `[content, visible, side, align]` 依赖矩阵；
   - 必须使用 `useLayoutEffect` 而非 `useEffect`，确保在浏览器将 DOM 绘制上屏（Paint）之前完成几何测量与坐标更新，杜绝视觉闪烁（Flicker）或旧坐标向新坐标跳变；
2. **实时几何读取与计算**：
   ```tsx
   useLayoutEffect(() => {
     if (!visible) return;
     const el = triggerRef.current;
     const tip = tipRef.current;
     if (!el || !tip) return;
     const rect = el.getBoundingClientRect();
     const next = calcPosition(rect, tip.offsetWidth, tip.offsetHeight, side, align);
     setPos((prev) =>
       prev &&
       prev.top === next.top &&
       prev.left === next.left &&
       prev.actualSide === next.actualSide &&
       prev.arrowLeft === next.arrowLeft &&
       prev.arrowTop === next.arrowTop
         ? prev
         : next,
     );
   }, [content, visible, side, align]);
   ```

### 3.2 坐标比对防抖与对象引用保活
- 在 `setPos` 状态更新函数中，逐项严格比对 `next` 与当前 `prev` 的 `top`、`left`、`actualSide`、`arrowLeft`、`arrowTop` 5 个物理坐标值；
- 若全部相等，**坚决沿用旧的 `prev` 对象引用**；
- 成功阻断「新 pos 引用 $\to$ 组件重新渲染 $\to$ useLayoutEffect 再次执行」的恶性循环，兼顾精准定位与零额外渲染开销。

### 3.3 研发与设计规范沉淀（`AGENTS.md`）
- 在根目录 `AGENTS.md`【Tooltip 规范（强制）】中沉淀强制契约：
  > 动态变化内容（如二段确认文案切换）下 Tip 必须在绘制前（`useLayoutEffect`）按最新测量宽高自动重算锚定坐标，坐标未变时复用旧引用阻断重渲染死循环，严禁浮层沿用旧坐标产生错位悬空。

---

## 4. 关键改动文件清单

- `src/renderer/src/components/Tip.tsx`：引入 `useLayoutEffect` 监听 `content` 变更并在绘制前重算锚定坐标，增加坐标全等引用保活机制
- `src/renderer/src/components/Tip.test.tsx`：新增「内容变化时按新尺寸重算位置（二段确认文案切换后不错位）」专项单元测试
- `docs/features/04-features/04-43-custom-tooltip.md`：同步更新自定义 Tooltip 模块文档

---

## 5. 验证结果

1. **专项单元测试（`Tip.test.tsx`）**：
   - 模拟挂载带动态切换文案的 Tip 组件；
   - 验证初始短文案坐标；更新为长文案后，触发 `act` 刷新，断言 `tip.style.left` 立即按照长文案更宽的尺寸自适应调整左偏移以保持居中；
   - 再次切回短文案，断言坐标平滑复原；
   - 测试用例 4/4 全部 PASS（包含延迟显示、onlyOverflow 与自适应重定位）。
2. **全量类型检查**：
   - `npm run typecheck:web` 全绿通过，`hooks-guard` 静态守卫检查通过（无条件/循环内调用 Hook 违规）。
