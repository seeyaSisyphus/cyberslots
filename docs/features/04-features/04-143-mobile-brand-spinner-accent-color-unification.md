# 4.143 移动端 BrandSpinner 品牌星芒加载图标配色全链路收敛 · 消除浅色模式下继承 currentColor 导致的墨色发黑 · 全应用页面大占位与活动窗统一绑定品牌主体色 var(--accent) / var(--brand-star)

> 对应源码：
> - **核心对话流与活动窗**：`mobile/src/pages/SessionPage.tsx`、`mobile/src/components/SideChatOverlay.tsx`、`mobile/src/components/TurnParts.tsx`、`src/renderer/src/components/MessageList.tsx`
> - **顶栏行条与在途浮层**：`mobile/src/components/LiveScreenPill.tsx`、`mobile/src/components/LiveTicker.tsx`、`mobile/src/components/LiveScreenOverlay.tsx`、`mobile/src/components/CronRail.tsx`、`mobile/src/components/SlashSheet.tsx`、`mobile/src/components/VoiceInputOverlay.tsx`、`mobile/src/components/WorktreeToggle.tsx`
> - **页面级大占位与面板读取态**：`mobile/src/pages/ArchivePage.tsx`、`mobile/src/pages/SettingsPage.tsx`、`mobile/src/pages/RacePage.tsx`、`mobile/src/pages/HomePage.tsx`、`mobile/src/components/SearchSheet.tsx`、`mobile/src/components/UndoSheet.tsx`、`mobile/src/components/MdMermaid.tsx`、`mobile/src/components/SessionUsageSheet.tsx`、`mobile/src/components/RaceAuditCard.tsx`、`mobile/src/components/RaceDecisionCard.tsx`、`mobile/src/components/FolderBrowser.tsx`、`mobile/src/components/workspace/ChangeDiffView.tsx`、`mobile/src/components/workspace/FilePreviewView.tsx`、`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`、`mobile/src/components/workspace/WorkspaceSheet.tsx`、`mobile/src/components/workspace/WorkspaceCreateSheet.tsx`、`mobile/src/components/ExportSheet.tsx`、`mobile/src/components/PushSettings.tsx`、`mobile/src/components/PushDeviceManager.tsx`
> - **测试用例**：`mobile/src/components/BrandSpinner.test.tsx`、`mobile/src/components/TurnParts.edit.test.tsx`

---

## 1. 背景与问题诊断

在 CyberSlots（赛博老虎机）的品牌设计体系中，`BrandSpinner` 作为 Lv1 核心品牌动效组件（三颗 AI 星芒 ✦✦✦ 错峰脉冲），承担着全应用「进行中 / 等待 / 思考」的品牌视觉锚点。按照项目规范，AI 思考与运行状态的品牌象征色恒为香槟金/金色（`var(--accent)` / `var(--brand-star)`）。

然而在移动端（PWA / 手机浏览器）的使用场景中，尤其在**浅色模式（Light Mode，纯白底背景）**下，用户在观察会话交互与面板加载时反馈了严重的色彩失真与体验缺陷：
1. **星芒墨色发黑变脏斑**：
   - `BrandSpinner` 的 SVG `fill` 属性默认使用 `color || 'currentColor'`；
   - 在绝大多数文字混排与会话流场景中（如对话流底部的 `Working…`、派发中、排队中，以及活动窗内的 `Running`、`Exploring`、`Generating…`），宿主容器正文文字均为深色中性墨（`--ink: #0f172a`）；
   - 导致三颗原本代表智慧与活力的金色 AI 星芒直接继承了宿主墨色，呈现为突兀、刺眼的纯黑色/深灰色圆斑，用户直观感受如同屏幕上的污渍与黑点，彻底丧失品牌辨识度。
2. **全应用配色规则散落、缺少统一约束**：
   - 移动端早期移植时，各页面与浮层组件对 `BrandSpinner` 的调用缺乏系统性配色规范；
   - 部分位置未传 `color` 导致依赖 `currentColor` 泛黑，部分位置使用了不一致的透明度或色阶；
   - 页面级居中大 loading（如归档页、设置页、赛马页全屏占位）缺少高贵温润的品牌香槟金（`var(--brand-star)`）统筹，视觉断层明显。

本项改动属于**功能设计遗漏与品牌视觉规范全链路收口**（系统设计时规划了 BrandSpinner 品牌动效，但移动端移植时遗漏了显式主题色绑定的硬性契约，导致浅色模式全链路星芒发黑）。

---

## 2. 核心改动与分层落地

本轮重构从三个层次对全应用共 32 处涉及 `BrandSpinner` 的调用点进行了地毯式清扫与收敛：

### ① 核心对话流与活动窗主体色强制绑定（Commit `10eedf0`）

对话流与工具活动窗是用户与 AI 交互的最核心高频视觉焦点：
- **`mobile/src/pages/SessionPage.tsx` / `mobile/src/components/SideChatOverlay.tsx`**：
  - 会话流尾部在途状态胶囊（派发中、排队中、Working… 状态指示）全面显式注入 `color="var(--accent)"`；
  - 彻底根除浅色模式下流尾三星黑化问题，使正在思考的脉冲动效始终以饱满金色呈现。
- **`mobile/src/components/TurnParts.tsx`**：
  - `ActivityWindow`（活动窗）头部状态指示行：`Running` 与 `Exploring` 状态的 `BrandSpinner` 显式绑定 `color="var(--accent)"`；
  - `ToolLine`：单条工具执行进行态左侧插槽的 `BrandSpinner` 显式绑定 `color="var(--accent)"`；
  - `EditCard`：文件编辑小卡片进行态（`Generating…`）右侧的 12px `BrandSpinner` 显式绑定 `color="var(--accent)"`。
- **桌面端同步对齐（`src/renderer/src/components/MessageList.tsx`）**：
  - `ActivityIndicator` 与 `VisionIndicator` 外层包裹容器同步补齐 `text-accent` 样式类，确保桌面端与移动端在任何主题下色彩表现 100% 同构。

### ② 顶栏行条、胶囊与浮层在途动画主体色统一（Commit `f40c759`）

将所有顶栏交互行条、状态指示胶囊与功能浮层中的运行中动画全部收拢到品牌主体色 `var(--accent)`：
- **画面观测行条与浮层（`LiveScreenPill.tsx` / `LiveTicker.tsx` / `LiveScreenOverlay.tsx`）**：
  - 观测行条 acting 动效与浮层最新工具运行中状态星芒统一注入 `color="var(--accent)"`；
  - **2026-12-12 更新**：`LiveScreenPill` 标题前的星芒已移除（行条左槽只留类别图标，状态由「正在操作 × / 操作了 ×」文案承载），本条配色约束对其不再适用，详见 [04-123](04-123-mobile-remote-live-screen-and-binary-screencast.md) §9；
  - 画面观测全屏浮层中的审批等待指示行 `BrandSpinner` 显式指定 `color="var(--accent)"`。
- **定时任务行条（`CronRail.tsx`）**：
  - 定时任务后台执行在途指示三星统一采用 `color="var(--accent)"`。
- **斜杠与快捷菜单（`SlashSheet.tsx`）**：
  - 斜杠菜单内引擎冷启动与探测在途的 `BrandSpinner` 统一注入 `color="var(--accent)"`。
- **语音输入浮层（`VoiceInputOverlay.tsx`）**：
  - 实时语音识别建立连接与等待服务就绪期间的星芒动画统一为 `color="var(--accent)"`。
- **工作区切换（`WorktreeToggle.tsx`）**：
  - 隔离工作区预查与切换在途指示动画统一对齐 `color="var(--accent)"`。

### ③ 页面级大占位与面板列表读取态全量收敛（Commit `b867788`）

按视觉分级对页面级大占位与局部面板读取态实施分级色彩归一化：
- **页面级居中大占位（绑定 `--brand-star`）**：
  - `ArchivePage.tsx`（已归档会话页居中 32px 大 loading）；
  - `SettingsPage.tsx`（设置页居中 32px 大 loading）；
  - `RacePage.tsx`（赛马监控页居中 22px 加载指示）；
  - 统一显式绑定为高贵温暖的品牌金色 `color="var(--brand-star)"`，消除页面初次载入时的黑灰色块。
- **内联检索与轻量面板读取态（绑定 `--accent`）**：
  - `HomePage.tsx`（项目分支读取中）；
  - `SearchSheet.tsx`（全量检索进行中）；
  - `UndoSheet.tsx`（变更回退历史解析中）；
  - `MdMermaid.tsx`（图表沙盒解析与渲染中）；
  - `SessionUsageSheet.tsx`（用量配额拉取中）；
  - 全部显式注入 `color="var(--accent)"`。
- **赛马状态卡片（绑定 `--accent`）**：
  - `RaceAuditCard.tsx`（赛马审查进行中）；
  - `RaceDecisionCard.tsx`（决策等待与修订进行中）；
  - 显式绑定 `color="var(--accent)"`。
- **工作区文件树与变更对比流（绑定 `--accent`）**：
  - `FolderBrowser.tsx`（跨端目录树加载）；
  - `ChangeDiffView.tsx`（Git 差异比对读取）；
  - `FilePreviewView.tsx`（文件预览在线加载）；
  - `WorkspaceFilesSheet.tsx`、`WorkspaceSheet.tsx`、`WorkspaceCreateSheet.tsx`；
  - `ExportSheet.tsx`、`PushSettings.tsx`、`PushDeviceManager.tsx`；
  - 全量完成 `color="var(--accent)"` 的统一样式绑定。

---

## 3. 研发与设计规范沉淀（`AGENTS.md`）

在 `AGENTS.md`【品牌 loading 动效规范（强制）】下的 `### 硬性规则` 中固化以下强制约束：

> **BrandSpinner 颜色绑定契约（强制）**：
> `BrandSpinner` 必须显式绑定品牌主体色（行内/活动窗/行条传 `color="var(--accent)"` 或外层容器声明 `text-accent`，页面级大占位传 `color="var(--brand-star)"`）；严禁依赖默认 `currentColor` 导致浅色模式下继承正文墨色（`--ink: #0f172a`）呈现为发黑灰点（2026-09-11 收口）。

---

## 4. 验证与测试

1. **BrandSpinner 专属单元测试（`mobile/src/components/BrandSpinner.test.tsx`）**：
   - 验证默认正确渲染 3 颗 AI 星芒与 `aria-label="loading"` 语义标签；
   - 验证支持自定义 `color` 属性注入；
   - 验证传入 `color="var(--accent)"` 时外层 SVG `fill` 属性精准获得 `var(--accent)`（4/4 PASS）。
2. **活动窗运行态单元测试（`mobile/src/components/TurnParts.edit.test.tsx`）**：
   - 验证在 `toolKind === 'edit'` 处于进行态时，内部渲染的 12px `BrandSpinner` 之 `fill` 恒为主体色 `var(--accent)`，断言测试 100% 通过（7/7 PASS）。
3. **全量回归验证**：
   - 移动端全部 79 个测试文件共 335 个测试用例全部通过（`npx vitest run` 100% PASS）；
   - 双配置类型检查零错误：`npm run typecheck`（Node + Web 双配置）与 `npm --prefix mobile exec tsc -- --noEmit -p tsconfig.json` 零报错；
   - 移动端生产打包构建成功：`npm --prefix mobile run build` 顺利产出构建资源。
