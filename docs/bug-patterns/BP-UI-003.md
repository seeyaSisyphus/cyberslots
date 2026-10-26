# BP-UI-003：手势结束宽限期误伤点击展开，贴底内容被顶出视口再上浮闪动

- **症状**：手机端实时输出贴底时，点击展开 subagent、工具调用、Thinking 或 Workflow 说明/阶段等任何可就地增删内容的面，最下面一行会被先往下顶到视野外，再上浮弹回，视觉上呈现明显闪动。
- **根因**：
  1. 移动端触摸滚动监听在手指抬起（`touchend`）后保留了 80ms 的惯性保护宽限期（`touchActiveRef = true`），以防原生惯性滚动打断或误判贴底。
  2. 但手势层此前未区分点按（tap，位移 $\le 8\text{px}$）与拖动（drag），点按抬手后紧随派发的 `click` 事件落在 80ms 宽限内，导致负责贴底的 `ResizeObserver` 在展开动画前段（如 220ms 的前 80ms）被整段拒写，底部内容被增高撑出视口；80ms 定时器到点后才由补底逻辑一把拉回。
  3. 子代理与赛马过程抽屉（`StreamPane`）未挂载内容级 `ResizeObserver`，卡片展开不触发 items 变更，导致抽屉内完全缺少就地展开的同帧贴底能力。
  4. 局部卡片（如旧版 WorkflowCard）自写 `useLayoutEffect` + rAF 逐帧钉距底量，与滚动容器打架且无法泛化到全量卡片。
- **修复模式**：
  1. **点按不是滚动手势**：`finishTouch` 内判定相对起点位移 $\le 8\text{px}$ 且未发生有效滚动位移时判定为 `tapped`，同步释放 `touchActiveRef` 并补齐按压期流式漂移；随后 click 引起的任何增高由滚动容器 `ResizeObserver` 在同一帧（布局后、绘制前）补底。拖动操作仍保留 80ms 惯性宽限。
  2. **阅读区补齐 RO 跟随**：`StreamPane` 挂载对直接子节点的 `ResizeObserver`（`MutationObserver` 补挂子节点增删），展开增高即时触发 `writeBottom`。
  3. **废除卡片级补底**：移除卡片内 `scrollPinRef` 与 rAF 循环，滚动位置唯一真源收归滚动容器。
- **错误示例**：
  ```ts
  // ❌ 抬手无条件进入 80ms 惯性宽限，拒写 scrollTop 导致 click 展开下坠再回弹
  const finishTouch = () => {
    // ...
    window.setTimeout(() => {
      touchActiveRef.current = false;
      // ...
    }, 80);
  };
  ```
- **正确实现**：
  ```ts
  // ✅ 区分 tap 与 drag：点按同步解除触摸态，RO 同帧钉底
  if (tapped && el && startedAt != null && Math.abs(el.scrollTop - startedAt) <= 1) {
    touchActiveRef.current = false;
    if (stickToBottomRef.current && !userInterruptRef.current && startedNearBottom) {
      el.scrollTop = el.scrollHeight;
    }
    return;
  }
  ```
- **回归锚点/守卫**：
  - `mobile/src/pages/SessionPage.questionJump.test.tsx` 用例 L「贴底点按就地展开：click 引起的增高由 RO 同帧钉底，拖动仍保留惯性宽限（契约 467）」。
  - `mobile/src/components/StreamPane.test.tsx` 用例「卡片就地展开（不改 items）的增高由 RO 同帧钉底；上翻打断后不钉（契约 467）」。
- **相关模式**：契约 467（`docs/agents/mobile.md`）、契约 202（公共件单一真源与禁止双写入）。
