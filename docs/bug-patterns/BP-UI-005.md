# BP-UI-005：弹窗遮罩手写 bg-black/*，浅色模式呈水泥灰/泥浆黑脏块

- **症状**：桌面客户端弹窗（工作流全景大窗、文件夹选择器、选区放大、赛马泳道放大等）在浅色模式（米色/纯白肤）下背景严重发黑发灰，底色通透感彻底丧失，呈现污浊的水泥灰/泥浆黑脏块。
- **根因**：
  1. **原语层未下沉默认遮罩**：`LayerSurface` / `OverlaySurface` / `ColumnOverlay` 过去未定义默认背景类，各调用方必须在 `className` 里手动指定；开发者与 AI 习惯性手写 `bg-black/30` ~ `bg-black/60 backdrop-blur-*`。
  2. **地鼠式局部排查**：历次修复仅按单次截图中的特定数值替换（如上次只改了 `bg-black/30`），遗漏其他不透明度数值，且测试用例自身常使用 `bg-black/*` 作为测试样本。
  3. **门禁缺位**：契约 289 长期仅作为文字规范存在，没有挂进 `typecheck:web` 静态门禁链。
- **修复模式**：
  1. **架构原语层单一真源**：`LayerSurface` 内部持有生效作用域 `placement.scope`；未显式传入背景类时，`window` 全屏模态自动注入 `modal-backdrop`，`column` 会话列内自动注入 `bg-transparent`。
  2. **AST + CSS 硬门禁**：在 `scripts/ui-guard.mjs` 设立 Rule U8 零容忍门禁：
     - `U8a`：禁止任何浮层原语或 `fixed/absolute inset-0` 遮罩元素使用 `bg-black/*`；
     - `U8b`：禁止 `column` 作用域浮层挂载 `modal-backdrop`；
     - `U8c`：强制守卫 `styles/index.css` 的 `.modal-backdrop` 浅色 alpha $\le 0.15$ 且带模糊滤镜。
- **错误示例**：
  ```tsx
  // ❌ 浅色模式下 50% 纯黑遮罩将米白画布直接压为泥浆灰
  <OverlaySurface mode="window" className="flex items-center justify-center bg-black/50 backdrop-blur-sm p-8">
  ```
- **正确实现**：
  ```tsx
  // ✅ 方式 A：省略背景类，由 LayerSurface 按 scope 自动注入 modal-backdrop
  <OverlaySurface mode="window" className="flex items-center justify-center p-8">

  // ✅ 方式 B：显式声明标准毛玻璃遮罩
  <OverlaySurface mode="window" className="flex items-center justify-center modal-backdrop p-8">
  ```
- **回归锚点/守卫**：
  - 静态门禁：`node scripts/ui-guard.mjs`（U8 规则）与 `node scripts/ui-guard.mjs --selftest`。
  - 单元测试：`LayerSurface.test.tsx` 默认遮罩注入测试、`WorkflowRail.test.tsx`、`FolderBrowserModal.test.tsx`、`AirspaceMigration.test.tsx`、`WebErrorReportReview.test.tsx`。
- **复发记录（2026-10-29，第 6 次）**：契约 289 的「全屏模态用 `.modal-backdrop`」口径已落地，但**只覆盖了原语层默认注入路径**；仓库仍有 12 处弹窗在调用点手写 `bg-black/30` 绕过底座（浏览器 6 文件 / 调度与设置 3 文件 / 工作区 2 文件），其中内置浏览器「反馈报错给 Agent」复核层被用户截图再次报障。**补充修复模式**：口径落地时必须同时做「同色值全仓排查 + AST 零容忍门禁」，只改原语层默认值挡不住调用点显式传 `className` 的手写路径。
- **相关模式**：契约 289（`docs/agents/session.md`）。
