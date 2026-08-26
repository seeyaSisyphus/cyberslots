# 4.56 手机端引擎品牌图标（桌面 EngineIcon 同源拷贝）

> 手机端引擎选择界面此前用纯文字标签——桌面 `EngineIcon` 早就把每个引擎做成单色 SVG 字形（codex=OpenAI 结、kimi=K 字、opencode=块状光标银渐变、omp=π 粉紫渐变、claude=珊瑚橙星、dsh=黑鲸、antigravity=红绿蓝渐变拱线）。手机端缺失让用户只能靠文字记引擎外观。属「引擎品牌字形只按桌面规划、未按手机端三处选择界面规划」的功能设计补齐。

## 同源策略

新建 `mobile/src/components/EngineIcon.tsx` —— 与桌面 `src/renderer/src/components/EngineIcon.tsx` **逐字段同源**（同样的 SVG path、同样的渐变 ID、同样的 color stop、同样的 fill="currentColor"）。

桌面 `EngineIcon` 体积大且依赖 `useId` + `Tip`（桌面 Tooltip），手机端不需要 `Tip`（自身有悬浮反馈）、`useId` 仍然需要（antigravity 渐变 `<linearGradient id>` 唯一性）。故手机端只取 `const ENGINE_PATHS` + 渲染壳，不取 `Tip` / 按钮态 / 主题切换逻辑。

**自动同步脚本**：`scripts/gen-mobile-engine-icon.mjs` 从桌面 `EngineIcon.tsx` 抽 `const ENGINE_PATHS` 块 + 重写文件头 + 注入手机端导入语句，输出到 `mobile/src/components/EngineIcon.tsx`。桌面字形更新后跑一次即可同步，零逐字手工拷贝。

## 三处覆盖

| 位置 | 渲染 | 选中态 |
|---|---|---|
| **输入框控件行**（SessionPage 引擎按钮） | 28×28 方块 + 14px 字形 + `bg-active` 背景 | 引擎名移到 aria-label（读屏/长按可见） |
| **新建对话引擎九宫格**（HomePage 弹层） | 字形在上 14px + 引擎名在下 11px（竖排） | `var(--accent)` 金色填充（同桌面选中态） |
| **切换引擎（fork）弹窗**（SessionPage 弹层） | 字形 + 引擎名横排 | 与新建对话同款 |

未安装引擎在九宫格里置灰（`opacity: 0.35`）且 `disabled`，与桌面同款。

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = 新建 `mobile/src/components/EngineIcon.tsx`（同源字形）+ 新建 `scripts/gen-mobile-engine-icon.mjs`（桌面 → 手机端同步脚本）+ `mobile/src/pages/SessionPage.tsx`（三处接入）+ `mobile/src/pages/HomePage.tsx`（新建对话网格接入）

> [← 返回总览](../index.md)