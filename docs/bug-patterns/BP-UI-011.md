# BP-UI-011：同一 UI 状态两个写入者 → 渲染期 setState 往返 → React #185 整页崩

- **症状**：手机端对运行中会话的最新排队提问点「引导」后，队列快照落地、乐观提问气泡上屏，随即整页崩（`Minified React error #185`，Maximum update depth exceeded）；回首页重进同一会话即恢复。
- **根因**：`SessionPage` 的「乐观气泡上屏后绘制前钉底」layout effect 在写完 `scrollTop` 后，又无条件 `setAtBottom(true)`；而 `atBottom`（贴底镜像）的唯一真源本应是滚动事件按真实几何写入。两处写入者互相覆盖，每拍新内容上屏（`shown` 变化）都会重跑该 effect，嵌套更新超过 React 上限即抛 #185。
- **修复模式**：滚动镜像状态只允许 scroll 事件写；绘制前钉底 effect 只写 `scrollTop`，不再回写镜像状态（契约 221「位置归属校验」在移动端的落地）。
- **错误示例**：

  ```tsx
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setAtBottom(true); // ← 第二个写入者：与 scroll 事件的真实几何判定互相覆盖
    }
  }, [shown, sending, enqueuing, turnBusy]);
  ```

- **正确实现**：

  ```tsx
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight; // 只写滚动位置；atBottom 由 scroll 事件按真实几何维护
    }
  }, [shown, sending, enqueuing, turnBusy]);
  ```

- **回归锚点/守卫**：`mobile/src/pages/SessionPage.steerCancel.test.tsx` 用例「快照补泡触发钉底时，不覆盖滚动事件刚判定的离底态」——夹具复刻「近底跟随仍开启、但尚未到底缘」的中间态，用 React Profiler 统计这次正文上屏引发的提交次数：旧实现 4 次（多出 `atBottom` 往返两次）、修复后 2 次；变异自检（把 `setAtBottom(true)` 加回）必须精准转红。
- **相关模式**：`BP-UI-003`（贴底内容被顶出视口）、`BP-UI-010`（迟到回调污染状态）——同属「状态写入者不是唯一真源」族。
