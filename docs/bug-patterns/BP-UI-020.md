# BP-UI-020：输入框收起落到底部时向上回弹 5px（落定切 `block` + 占位盒叠算内边距）

- **症状**：手机端输入框「原地上浮放大」后点收起，高度插值一路平滑下降，最后贴到底部的那一帧却先向上弹一下（卡片顶缘上跳约 5px）再停稳，观感像卡顿；同时占位盒交接还多出 4px 高度差。
- **根因**：
  1. `MobileComposerExpandShell` 的槽位外框（`slotRef`）与卡片外框（`data-composer-card`）只在 `floating === true`（展开 / 上浮 / 收起动画期）挂 `flex flex-col`，`phase` 落定为 `collapsed` 后退回 `display: block`。原生 `<textarea>` 默认 `display: inline-block`，在 `block` 容器里按行盒基线排布，底部多出约 5px 降部（descender）留白；而测高（`measureNaturalHeight`）与整个 `collapsing` 期间都在 `flex-col` 里没有这部分留白 —— 于是落定瞬间卡片从 124px 涨到 129px、顶缘被向上顶回 5px，同时触发 Blink `ReattachLayoutTree`。
  2. 占位盒高度直接写 `naturalH`（在 `slotEl` 上测得，含 `slotEl` 自身 `pt-1` = 4px），而外层 `outerRef` 也已经带 `pt-1`；收起落定卸载占位盒时外层高度少算 4px，形成第二次高度跳变。
- **修复模式**：
  1. 槽位外框与卡片外框在收缩态恒定保持 `flex flex-col`（只随 `floating` 切换定位 / 伸缩类），杜绝 `flex ↔ block` 布局树重建与 `<textarea>` 基线回弹；
  2. 占位盒高度 = `naturalH - slotEl` 自身 `paddingTop`（`Math.max(0, …)`），保证卸载占位盒交回文档流时外层高度残差 0px。
- **错误示例**：
  ```tsx
  className={floating ? 'absolute inset-x-0 bottom-0 z-20 flex max-h-full flex-col px-3.5 pt-1' : ''}
  // 占位盒直接写含 slot 自身内边距的测高值
  placeholderRef.current.style.height = `${naturalH}px`;
  ```
- **正确实现**：
  ```tsx
  className={floating ? 'absolute inset-x-0 bottom-0 z-20 flex max-h-full flex-col px-3.5 pt-1' : 'flex flex-col'}
  // outerRef 已自带 pt-1，占位盒必须扣除浮动槽位自身顶部内边距
  placeholderRef.current.style.height = `${Math.max(0, naturalH - slotPadTop)}px`;
  ```
- **回归锚点/守卫**：`mobile/src/pages/SessionPage.expand.test.tsx`（双 rAF 过渡用例：断言收缩态与收起落定后 `slot` / `card` 均含 `flex-col`，并断言占位盒高度为 `naturalH - 4px`）；契约 507 已写入同等约束。桌面端 `src/renderer/src/components/ComposerExpandShell.tsx` 收缩态本就恒为 `relative flex flex-col`，是本次对齐的参照实现。
- **相关模式**：`BP-UI-003`（贴底内容被顶出视口再上浮闪动）、`BP-UI-006`（弹层动画结束后整片重光栅闪一下）—— 同为「动画收尾一帧几何 / 合成跳变」，但根因不同，各自独立记录。
