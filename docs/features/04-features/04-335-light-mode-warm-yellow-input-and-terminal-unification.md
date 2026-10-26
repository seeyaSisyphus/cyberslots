# 4.335 浅色暖黄主题全场景纯白消除与输入/终端阶梯色彩收口（契约 476）

## 背景与用户诉求

在桌面客户端浅色模式（默认米色/暖黄色阅读调）下，用户反馈多处核心交互界面的底色严重发白，与整体暖色调产生强烈割裂：
1. 「浅色模式的terminal，新建对话里的各个选择框，对话输入框感觉还是纯白色的呢，和整体暖黄色不符合」；
2. 「还有设置页里各个菜单，用量小窗。你需要全面排查」；
3. 「设置的搜索框还有问题」；
4. 用户附带内置网页调试抽屉（WebDebugDrawer）控制台级别下拉菜单（「全部 ∨」）的实拍图并追问「这个小下拉框也是白色？」；
5. 用户附带全屏实拍图（左侧为暖黄会话正文与输入框，右侧为全高内置终端 Terminal，底部为 PowerShell 命令行）明确指出：「浅色模式下，输入框和terminal应该改成匹配浅黄色吗，现在是白色」。

## 根因与色度学分析

属**功能设计遗漏与视觉交互收口**：
项目设计规范（`src/renderer/src/styles/index.css`）明文确立了色彩设计准则：
> *“浅色 = 与暗色对称的「暖色相单一明度阶梯」：全部锚定 `--bg` 奶油色的黄相（$\approx 48^\circ$），只用小步明度差分层。**禁止混入中性灰白/纯白 —— 色温打架会让卡片块状割裂**”*

然而在既有实现中，存在三处具体设计偏差：
1. **全局 `--bg-input` 变量数值严重过亮**：原代码在 `:root` 中将 `--bg-input` 定义为 `#fffef8`（明度高达 **$98.6\%$**，RGB 蓝光分量高达 $248$，相对亮度 $Y = 0.989$）。在人眼视觉感知中，该值与 `#ffffff` 冷纯白几乎完全一致，色相偏移到了 $51.4^\circ$。由于全应用 90% 以上的输入框、数字选择框、`<Select>` 下拉框及其展开的弹出菜单（`role="listbox"`）、会话用量小窗（`SessionUsageChip`）、上下文占用弹窗（`ContextRing`）等均统一消费 `bg-bg-input`，导致全应用所有输入与弹出菜单区域呈现出突兀刺眼的纯白孤岛；
2. **TerminalPanel 终端背景读取 `--bg-input`**：终端面板外层容器挂载 `bg-bg-input`，内部 xterm.js 实例在 `readTheme()` 中读取 `v('--bg-input')`。由于旧变量为 `#fffef8`，导致右侧整面占据半屏的终端区域变成大面积冷白强反光块，与左侧主会话的奶油色背景（`--bg: #fffcf0`）剧烈对立；
3. **设置页侧栏搜索框层级错配**：设置页左侧侧栏处于画布层（`--bg-canvas: #f0ecdf`，明度 $90.8\%$），此前搜索框直接挂载了 `bg-bg-input`，造成高达 $+7.8\%$ 的明度跳变，破坏了侧栏与主侧栏（`Sidebar.tsx`）的同级视觉平滑节奏。

### 阶梯色彩对账（修复前后对比）

| Token | Hex 色值 | RGB | 色相 $H$ | 明度 $L$ | 相对亮度 $Y$ | 与正文 `--ink` 对比度 | 视觉定位与修复说明 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`--bg-canvas`**（画布） | `#f0ecdf` | $(240, 236, 223)$ | $45.9^\circ$ | $90.8\%$ | $0.838$ | $10.37:1$ | 底层浅驼暖灰（标题条、侧栏） |
| **`--bg`**（内容主底） | `#fffcf0` | $(255, 252, 240)$ | $48.0^\circ$ | $97.1\%$ | $0.972$ | $11.93:1$ | 奶油浅暖底（会话列浮层、弹窗卡片） |
| **`--bg-panel`**（面板） | `#f9f6ea` | $(249, 246, 234)$ | $48.0^\circ$ | $94.7\%$ | $0.920$ | $11.33:1$ | 浅面板奶黄（设置搜索框、RightDock 侧栏） |
| **旧 `--bg-input`** 🔴 | `#fffef8` | $(255, 254, 248)$ | $51.4^\circ$ | **$98.6\%$** | **$0.989$** | $12.14:1$ | **旧值：刺眼冷纯白，造成全场景白块突兀** |
| **新 `--bg-input`** 🟢 | `#fcf8ec` | $(252, 248, 236)$ | $45.0^\circ$ | **$95.7\%$** | **$0.939$** | $11.55:1$ | **新值：居于主底与面板间的温润象牙暖纸阶梯** |
| **`--line`**（边框） | `#e9e4d3` | $(233, 228, 211)$ | $46.4^\circ$ | $87.1\%$ | $0.775$ | $9.64:1$ | 浅黄细线 |
| **`--ink`**（正文墨色）| `#37352f` | $(55, 53, 47)$ | $45.0^\circ$ | $20.0\%$ | $0.036$ | $1.00:1$ | 深褐墨 |

---

## 方案与实现

### 1. 全局 `--bg-input` 变量收敛至象牙暖纸阶梯（`src/renderer/src/styles/index.css`）
- 将 `:root` 浅色暖黄模式下的 `--bg-input` 由 `#fffef8` 替换为 `#fcf8ec`；
- **全场景自然受益**：
  - **对话输入框（`Composer.tsx`）**：主输入区与长文全屏放大输入框底色整体进入象牙暖纸色阶，文字输入体验柔和不刺眼；
  - **终端面板（`TerminalPanel.tsx`）**：外层容器与内部 xterm.js 自动重载为 `#fcf8ec`，大面积终端控制台输出转为护眼暖调纸张质感，彻底消除冷白反光；
  - **新建会话落地页（`NewSessionView.tsx`）**：Chat / Project / Workspace 三大引导卡、Projects 历史方块与 Workspaces 列表块全量收归暖色；
  - **通用主题化下拉组件（`Select.tsx`）**：所有下拉触发按钮与展开后的 `role="listbox"` 选项菜单浮层底色全部收归暖黄；
  - **用量与监控弹窗（`SessionUsageChip.tsx` / `UsageView.tsx`）**：顶栏 token 用量明细卡、日期范围选择浮层、数据点气泡等全部收归暖黄；
- **内置浏览器批注层跨进程对齐（`src/main/webbrowser/annotationLayer.ts`）**：同步将 `PALETTE.light.input` 更新为 `#fcf8ec`，保持注入页面的调色板与客户端主窗口像素级一致。

### 2. 设置页侧栏搜索框视觉层级矫正（`src/renderer/src/components/SettingsView.tsx`）
- 设置页左侧侧栏容器（`aside`）继承 `--bg-canvas: #f0ecdf`；
- 将搜索框的类名由 `bg-bg-input` 调整为 `bg-bg-panel`（`#f9f6ea`）；
- 将明度落差从 $+7.8\%$ 压缩至 $+3.9\%$，与左侧主导航栏（`Sidebar.tsx`）的 `+ 新会话` 按钮保持严格同级的微凸起节奏，消灭白斑断层；
- 严格保持 11 字节等长替换，通过 `arch-budget-guard` 架构棘轮门禁。

---

## 契约沉淀

在 `docs/agents/ui.md` 沉淀契约 476，并经 `scripts/agents-md.mjs sync` 同步至根目录 `AGENTS.md`：
> **476. 浅色暖黄主题单一明度阶梯与输入/终端全场景禁纯白契约（强制）**：桌面浅色模式遵循单一色相暖黄米调（$H \approx 45^\circ \sim 48^\circ$），严禁混入纯冷白（`#ffffff` / `#fffef8`）破坏色温统一；`--bg-input` 必须严格收敛在温润象牙暖纸阶梯（`#fcf8ec`，明度 $L \approx 95.7\%$，居于主底 `--bg: #fffcf0` 与面板 `--bg-panel: #f9f6ea` 之间），全应用对话输入框（`Composer`）、全屏长文放大框、终端（`TerminalPanel` xterm 引擎与容器）、新建会话选择框（`NewSessionView`）、所有 `<Select>` 组件触发框与其弹出选项菜单（`role="listbox"`）、用量与上下文小窗等一律统一消费 `--bg-input`；处于画布层（`--bg-canvas: #f0ecdf`）的设置页侧栏搜索框等控件禁止使用 `--bg-input` 制造突兀白块，必须使用 `--bg-panel`（`#f9f6ea`）平滑融入侧栏底色。

---

## 关键文件与改动面

- `src/renderer/src/styles/index.css`（全局 `--bg-input` 调整为 `#fcf8ec`）
- `src/main/webbrowser/annotationLayer.ts`（内置浏览器批注层调色板同步）
- `src/renderer/src/components/SettingsView.tsx`（设置页搜索框调整为 `bg-bg-panel`）
- `docs/agents/ui.md`（契约 476 沉淀）
- `AGENTS.md`（契约 476 索引同步）

---

## 验证与测试记录

1. **色度学与对比度验证**：
   - 新 `--bg-input`（`#fcf8ec`）对正文墨色 `--ink`（`#37352f`）对比度为 **$11.55:1$**，远高于 WCAG AAA 级（$7.0:1$）标准，兼具极佳的可读性与温润护眼度。
2. **自动化测试与静态门禁**：
   - 运行定向单测套件：`Select.test.tsx`、`NewSessionView.test.tsx`、`Composer.modelPicker.test.tsx`、`SettingsView.modelVisibility.test.tsx`、`SessionUsageChip.disclosure.test.tsx`、`packGate.smoke.test.ts`，**全部通过**；
   - 运行架构门禁：`node scripts/agents-md.mjs check` 校验通过（459 条契约 / 9 大领域无漂移）；
   - 运行范围门禁：`scope:check` 验证通过，改动面 0 越界；
   - 运行构建与打包检查：`npm run build` 全量打包成功，CSS 产物确认生成 `--bg-input: #fcf8ec;`。
3. **实测说明**：
   - 用户当前屏幕上呈现的纯白色由于客户端为此前启动的旧实例，重新打包或重启后，输入框、终端、小下拉框与设置页将全部一致转为浅暖黄色。
