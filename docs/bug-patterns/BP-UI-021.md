# BP-UI-021：全选判定跨 API 比文本，多行 / 带胶囊输入被判成部分选择

- **症状**：输入框里有「多行正文 + 图片附件」时，Ctrl+A → Ctrl+C 到另一个会话 Ctrl+V，正文与文件胶囊都在、**图片全部丢失**；单行纯文本时同一操作正常。含文件胶囊的单行输入同样只复制文字与胶囊。
- **根因**：全选闸口 `isFullSelection` 用 `el.textContent` 与 `Selection.toString()` 直接比较 —— 两个 API 的换行与胶囊口径都不同：`<br>` / `<div>` 换行只出现在 `Selection.toString()`；`.oc-file-chip { user-select: none }` 又让 `Selection.toString()` **跳过胶囊文字**（`textContent` 保留）。于是 Ctrl+A 明明选中全部，判定却为「部分选择」，走普通复制分支 —— 图片缩略图在 `contentEditable` 之外的独立行，只有全选分支（`onFullCopyCut`）才会写进剪贴板，故从未被复制（探针实测 `Clipboard.write()` 命中 0 次）。
- **修复模式**：判定「选区是否覆盖整个输入框」只比**同一个序列化函数**对「输入框」与「`range.cloneContents()` 克隆片段」的输出（`<br>` / `<div>` 计换行、`[data-chip]` 计 `名(路径)`、nbsp 折叠成空格后 `trim`、容忍 Chromium 末尾哨兵 `<br>` / 空 `<div>`）；比较前先校验 `!sel.isCollapsed`、`rangeCount > 0`、`el.contains(range.commonAncestorContainer)`。
- **错误示例**：`norm(el.textContent) === norm(sel.toString())`。换成 `innerText` 只是换了个近似口径 —— 胶囊文字仍被 `user-select: none` 跳过。
- **正确实现**：`serialize(el, true)` ↔ `serialize(holder, true)`（`src/renderer/src/components/ChipInput.tsx` 的 `isFullSelection`）。
- **回归锚点/守卫**：`src/renderer/src/components/ChipInput.copyCut.test.tsx`（多行 `<br>` / 多胶囊 / `<div>` 空行与末尾哨兵 / 选区在框外 / 模拟 Chromium `Selection.toString()` 跳过胶囊）；`test/composerMultilineCopyPaste.chromium.test.ts`（真实 Chromium 跨会话 Ctrl+A/C → Ctrl+V，多行 + 2 胶囊 + 3 张 PNG，另含 `<div>` 块级换行与部分选择不误触发）；契约 740。
- **相关模式**：BP-UI-015（同一语义两处口径分叉，各自取近似值）。
