# 4.131 移动端重度交互顶格全屏沉浸化（用量/赛马/长文输入 fullHeight）与设置页纯净一体化现代流重构

> 对应源码：`mobile/src/components/Sheet.tsx`、`mobile/src/components/UsageSheet.tsx`、`mobile/src/components/RaceFireSheet.tsx`、`mobile/src/pages/SessionPage.tsx`（`ExpandedInputSheet`）、`mobile/src/pages/SettingsPage.tsx`、`mobile/src/components/PushSettings.tsx`、`mobile/src/components/PushDeviceManager.tsx`

---

## 1. 背景与问题诊断

在移动端（手机浏览器与已安装 PWA）实际使用过程中，暴露了两类突出的体验与排版痛点：

### ① 重度交互在半窗抽屉下被挤压与顶部蒙层割裂
- **长文输入（放大输入框）**：用户在会话中点击放大输入框进行长文或 Prompt 编写时，此前采用通用的 `82vh` 贴底抽屉（`dock` 模式）；移动端软键盘弹起会吃掉约 40%~50% 视口高度，导致输入区域被键盘与顶部 18% 遮罩半空上下夹击挤扁，可编辑视窗被极度压缩，严重破坏沉浸创作体验；
- **发起赛马向导（RaceFireSheet）**：属于高信息密度、多角色配置的重度发令表单（含需求输入、附件、6 大角色独立引擎/模型/思考深度、初审策略选择与发令按钮）；长表单需滑动数屏，在半窗抽屉下顶部露出的暗色遮罩不仅无交互意义，反而产生局促与顶部视觉断层；
- **用量统计看板（UsageSheet）**：Token 看板、请求次数、金额费用与多引擎/模型排行属于重度报表，需要大面积空间展开。

### ② 设置页底色割裂与生硬边框方盒
- 此前设置页自立门派采用 `bg-canvas` 灰色底色，与首页（`HomePage`）和会话页（`SessionPage`）的 `--bg` 主底色不一致；
- 设置行 `SettingRow` 带有外圈粗灰边框（`border border-line`）与独立白色方盒，分段选择器 `Segmented` 也存在嵌套双层边框，视觉繁琐不够通透；
- 页面向下滚动时长列表容易将返回按钮与分类 Tab 顶出视口。

本项改动属于**功能设计遗漏与移动端交互体验收口**（将重度任务从半窗抽屉升级为全屏沉浸形态，设置页收口为全端同构的纯净一体化流式排版）。

---

## 2. 核心改动与落地架构

### ① 通用抽屉壳扩展 `fullHeight` 顶格全屏沉浸能力（`Sheet.tsx`）
- `SheetProps` 接口新增 `fullHeight?: boolean`（默认 `false`）：
  - 传统轻量操作（菜单、确认框、单项选择等）继续保持优雅的悬浮卡片或 `82vh` 贴底半窗抽屉；
  - 重度任务开启 `fullHeight: true` 时，卡片高度强制设为 `h-[100dvh]` 占满视口，圆角收起为整屏矩形，顶沿直接与手机顶栏齐平；
  - 保留手势拦截与软键盘避让自适应能力。

### ② 用量看板与赛马发令向导顶格升级（`UsageSheet.tsx` / `RaceFireSheet.tsx`）
- **用量看板（UsageSheet）**：升级为 `fullHeight` 顶格抽屉，顶部配备吸顶毛玻璃 Header（`backdrop-filter: blur(20px)` + `color-mix(var(--bg) 88%, transparent)`）；大盘指标与长列表自由舒展；
- **发起赛马（RaceFireSheet）**：升级为 `fullHeight` 顶格抽屉，配备吸顶毛玻璃 Header（`🏇 发起赛马` + 关闭 X 按钮），6 角色配置自由滚动，底部发令大按钮吸底并自适应安全区。

### ③ 长文输入框升级全屏沉浸编辑器（`SessionPage.tsx`）
- `ExpandedInputSheet` 声明 `fullHeight` 与 `cardClassName="h-[100dvh] flex flex-col"`；
- 软键盘弹起时利用移动端系统 `interactive-widget=resizes-content` 特性，全屏编辑器自动平滑弹性缩短，将全部剩余可视高度释放给编辑文本，根除上下夹击。

### ④ 设置页纯净一体化现代流重构（`SettingsPage.tsx`）
- **底色全端归一**：设置页根容器背景色从 `bg-canvas` 统一为 `--bg`（纯白 `#ffffff` / 深邃黑金 `#1b1814`），全端主页面底色 100% 同构；
- **吸顶毛玻璃 Header**：顶部大标题栏（“设置” + 圆角返回按钮）与分类 Tab 栏合并为吸顶高通透毛玻璃容器（`z-20 shrink-0 backdrop-filter: blur(20px)`），内容区在毛玻璃下方优雅滑过隐去，返回键与 Tab 栏恒定吸顶可操作；
- **去硬线去方盒**：剥离 `SettingRow`、`PushSettings`、`PushDeviceManager` 上的独立实线边框，统一使用轻柔无边框底衬（`bg-bg-panel/75 rounded-2xl`）；
- **无边框分段选择器**：`Segmented` 组件移除硬边框，采用无边框底槽（`bg-bg-hover/80 rounded-xl`）+ 浮动滑块（`bg-bg shadow-xs`），彻底消除嵌套框（Box-in-Box）。

---

## 3. 研发规范沉淀（`AGENTS.md`）

在 `AGENTS.md`「移动端无硬线/无生硬嵌套框一体化规范（强制）」中沉淀第 54 条：
- **移动端重度任务顶格全屏沉浸与吸顶毛玻璃规范（强制）**：长文输入编辑（`ExpandedInputSheet`）、大表单向导（`RaceFireSheet`）与多维数据大看板（`UsageSheet`）等强输入态或多屏重度交互组件，一律禁止采用不满屏的贴底半窗抽屉（防软键盘弹起挤压剩余视口及顶部蒙层割裂），必须声明 `fullHeight: true` 顶格铺满 100% 视口（`h-[100dvh]`）；顶部统一配备吸顶高通透毛玻璃 Header（`backdrop-filter: blur(20px)` + `color-mix(var(--bg) 88%, transparent)`），内容区在其下方穿过隐去，关闭/操作入口恒定吸顶可达。

---

## 4. 验证与回归测试

1. **类型检查**：
   - 运行 `npm run typecheck`（Node + Web 双配置 + 194 个文件 AST hook guard 检查）全量 PASS。
2. **移动端单元测试套件**：
   - 运行 `npm test -- mobile/src/pages/SessionPage.expand.test.tsx` 4/4 PASS，验证长文输入弹层回填、编辑保存与发送链路；
   - 运行 `npm test -- mobile/` 全量通过（52 个测试文件，206 个用例全部 PASS）。
