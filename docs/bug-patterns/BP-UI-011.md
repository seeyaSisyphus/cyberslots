# BP-UI-011：Tailwind 非预设 z-index 类名漏写方括号致规则缺失，遮罩反骑内容全屏模糊

- **症状**：输入框原地上浮放大后，整个屏幕（包括输入框自身、正文和底栏操作条）全部被乳白色毛玻璃遮罩覆盖，模糊且无法点击。
- **根因**：移动端输入卡片浮动层写了 `z-25`，但 Tailwind CSS 仅预设 `z-0`、`z-10`、`z-20`、`z-30`、`z-40`、`z-50`，非预设数字必须写为 `z-[25]`。漏写方括号导致 Tailwind JIT 根本没有生成 `.z-25` 规则，卡片实际 `z-index` 成为 `auto`（层叠等级 0）。而背景遮罩带有生效的 `z-20`（`z-index: 20`），直接将遮罩层叠在卡片正上方，反骑并模糊了卡片自身。
- **修复模式**：
  1. 严格使用预设层级（背景遮罩 `z-10`、浮动卡片 `z-20`，桌面端背景 `z-20`、浮动卡片 `z-30`）；若需任意数值必须显式使用方括号 `z-[N]`；
  2. 单测显式断言卡片类名包含 `z-20` 且遮罩类名包含 `z-10`，防手误打字错漏。
- **错误示例**：
  ```tsx
  // 错误：z-25 无法被 Tailwind JIT 识别，导致卡片 z-index 变为 auto，被 z-20 遮罩覆盖
  <div className="absolute inset-0 z-20" /> {/* 遮罩 */}
  <div className="absolute inset-x-0 bottom-0 z-25" /> {/* 卡片 */}
  ```
- **正确实现**：
  ```tsx
  // 正确：使用标准阶梯，卡片 z-20 严格高于遮罩 z-10
  <div className="absolute inset-0 z-10" /> {/* 遮罩 */}
  <div className="absolute inset-x-0 bottom-0 z-20" /> {/* 卡片 */}
  ```
- **回归锚点/守卫**：
  - `mobile/src/pages/SessionPage.expand.test.tsx`（断言卡片 `z-20`、遮罩 `z-10`）
  - `src/renderer/src/components/Composer.expandCaret.test.tsx`（断言卡片 `z-30`、遮罩 `z-20`）
- **相关模式**：`BP-UI-009`（未就绪表单用 absolute 遮罩覆盖，内部控件 z-index 未 isolate 穿透显形）
