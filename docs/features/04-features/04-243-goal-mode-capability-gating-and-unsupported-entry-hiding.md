# 4.243 引擎原生 Goal 模式入口显隐能力门禁与不支持整体隐藏体系（支持保留与不支持隐藏 · 消除底栏置灰与菜单禁用不一致割裂 · 废弃不支持提示与死词条清理 · 活跃目标防御性例外保留 · 契约 190）

## 1. 概述与设计背景

在 CyberSlots 桌面客户端与移动端 PWA 中，Goal（目标模式）是驱动 AI 智能体长程自治运行的核心交互开关（切换为目标模式后，用户输入的文本将作为长期任务目标提交给引擎底层 Goal 机制推进执行）。

然而在过去的设计实现中，系统对不支持原生 Goal 的引擎（非 Codex 引擎，或会话能力快照中 `capabilities.goal !== true` 的引擎，如 Claude Code、Kimi、Omp 等）的入口呈现方式存在明显的交互割裂与逻辑矛盾：
1. **桌面底栏与 ＋ 菜单行为割裂**：
   - 在底栏宽度充足时，Goal 图标以置灰态呈现（`cursor-not-allowed text-ink-faint/50`），点击后触发一个悬浮 2.6 秒的不支持 Toast/Notice 提示条（`goalUnsupported`）；
   - 当视口挤压收缩、Goal 图标被收纳进 ＋ 菜单后，菜单中的 Goal 项却被写死为 `disabled={!goalCapable}` 且带 `opacity-45`，用户连点击查看不支持提示的机会都没有，形成底栏与菜单行为不一致的矛盾现象；
2. **移动端认知冗余与空间挤占**：
   - 移动端会话页（`SessionPage.tsx`）的 ＋ 菜单中，无论引擎是否支持，均固定渲染「目标模式」整行，不支持时仅展示中性灰的 `OFF` 胶囊，点击弹出 `goalModeNotSupported` 提示；在移动端窄屏受限的贴底抽屉中白白浪费了一行纵向空间，并带来视觉噪点；
3. **能力与入口心智错位**：
   - 当引擎本身不具备该项原生能力时，强行暴露置灰或禁用的入口并无实际操作意义，徒增误触可能与困惑。真正符合直觉的心智应当是「能力决定入口」——**引擎支持原生 Goal 则保留入口，不支持则整体隐藏**。

本项收口基于这一设计决策，彻底重构了双端 Goal 模式入口的显隐机制，以单一真源消除了两处入口割裂，在不支持引擎上实现纯净隐藏，同时确立了活跃目标的防御性保护与规范契约。

---

## 2. 根因分析与黄金判据

### 2.1 判据结论：功能设计遗漏与跨端交互体验收口

本项改动判定为**功能设计遗漏与跨端交互体验收口**：
- **设计不一致收口**：底栏「置灰且点击弹 Toast」与 ＋ 菜单「disabled 强行禁用不可点」属于同一交互在不同容器下的设计遗漏与行为冲突；
- **能力门禁规范化**：如同 Swarm 开关仅在引擎具备原生 swarm_mode 时渲染一样，Goal 模式入口理应遵循相同的能力判定标准（Capabilities Gating），无能力的引擎不应露出不可用的占位控件；
- **清理死状态机与冗余资源**：置灰逻辑衍生了专门的 `goalNotice` 局部状态、定时器以及双端各语言的 `goalUnsupported` i18n 词条，这些临时性代码在整体隐藏后全部成为死资产，需一并根除收口。

---

## 3. 关键架构与实现细节

### 3.1 桌面端单一真源与全入口隐藏（`src/renderer/src/components/Composer.tsx`）

在桌面端 `Composer.tsx` 中，抽象并确立单一真源判据：
```tsx
const goalCapable = meta?.capabilities?.goal ?? (meta?.engine ?? session?.engine) === 'codex';
/** ⚡ Goal 入口显隐单一真源：引擎支持原生 Goal 则保留（底栏与 + 菜单同逻辑）；
 *  不支持则整体隐藏，但已有活跃 goal 时例外保留（防状态被静默降级）。 */
const showGoal = goalCapable || goalActive;
```

1. **底栏图标隐藏**：
   - 底栏将 `<AnimatedBarItem visible={!hideGoal}>` 修正为 `<AnimatedBarItem visible={!hideGoal && showGoal}>`；
   - 彻底删除原先针对不支持引擎的置灰样式（`cursor-not-allowed text-ink-faint/50`）以及 `showTip` 里的不支持提示；
   - 引擎不支持且无活跃 goal 时，底栏完全不渲染 Goal 图标。
2. **＋ 菜单条目整体隐藏**：
   - ＋ 菜单原先不论是否支持都会渲染按钮，改为 `{hideGoal && goalCapable && (...)}`；
   - 移除 `disabled={!goalCapable}` 属性与 `opacity-45` 类名，支持时保持正常可点，不支持时整行不渲染，与底栏规则严格对齐。
3. **移除局部状态机与防御性拦截**：
   - 彻底移除 `goalNotice` 状态、`clearTimeout(goalNoticeTimer.current)` 以及 2.6s 自动消失逻辑；
   - 在 `toggleGoalMode` 开关函数中，若引擎不支持且无活跃 goal，直接执行静默 `return`，防御由于能力快照异步到达引发的时序竞态。

### 3.2 移动端 SessionPage ＋ 菜单同步门控（`mobile/src/pages/SessionPage.tsx`）

在移动端 `SessionPage.tsx` 中同步对齐能力判定：
```tsx
const goalCapable = runtime?.capabilities?.goal ?? session?.engine === 'codex';
```
1. **＋ 菜单项整行包裹门控**：
   - 将「目标模式」整行包裹于 `{goalCapable && (...)}` 条件渲染中；
   - 引擎不支持原生 Goal 时整行在抽屉中不渲染，不占位、无视觉噪点；
   - 移除原有行内为不支持态设置的 `opacity: 0.5` 胶囊与 `goalModeNotSupported` Toast 弹窗逻辑。
2. **状态横条独立性保证**：
   - 输入框上方的 Goal 状态横条（`GoalStatusPill` / `showGoalPill`）独立于输入区开关，只要会话中实际存在目标状态（`runtime?.goal`），横条依然能够正常展示与倒计时，不受入口隐藏影响。

### 3.3 活跃目标防御性例外保留（`goalActive`）

会话生命周期中可能存在以下边界场景：
- 会话原本在 Codex 引擎下创建了活跃 Goal 且正在执行中，中途被切至其他不支持 Goal 编辑的引擎；
- 或者通过外部 API、快捷指令等非底栏入口注入了 Goal；

此时会话拥有活跃目标（`goalActive: true`）。为防止「不支持即隐藏」导致用户无法在底栏查看、中断或操作已有目标，`showGoal` 特别设计了防御性例外：
```ts
const showGoal = goalCapable || goalActive;
```
当 `goalActive === true` 时，底栏依旧保留 Goal 按钮展示，防止目标状态被静默抹杀或失联。

### 3.4 废弃词条与资源清理

随着不支持弹窗机制的废除，全仓清理了无用的 i18n 词条：
- 桌面端：删除 `src/renderer/src/i18n/domains/onboarding.ts` 中的 `goalUnsupported`（中英两份）；
- 移动端：删除 `mobile/src/i18n/zh.ts`、`en.ts` 及 `types.ts` 中的 `goalUnsupported` 词条；
- 全局扫描确认无任何死引用。

---

## 4. 契约沉淀（`AGENTS.md` 契约 190）

在根目录 `AGENTS.md` 中，沉淀为第 190 条强制架构契约：

> 190. **引擎原生 Goal 模式入口显隐能力门禁与不支持整体隐藏契约（强制）**：桌面端（Composer 底栏与 ＋ 菜单）与移动端（SessionPage ＋ 菜单）在会话中呈现 Goal 目标模式开关时，必须统一依据会话能力快照 `capabilities.goal`（未启动过会话兜底 codex）与当前活跃目标状态 `goalActive` 构成单一真源（`showGoal = goalCapable || goalActive`）；引擎不支持原生 Goal 时整体隐藏所有 Goal 模式入口（底栏不渲染、＋ 菜单不渲染对应条目、彻底移除点击弹不支持 Toast/Notice），严禁采用「底栏置灰可点、菜单禁用不可点」的割裂形态与无效占位；当前存在活跃目标（`goalActive`）时作为防御性例外强制保留展示，防止已有目标状态被静默降级丢失。

---

## 5. 验证记录

### 5.1 自动化测试覆盖

1. **桌面端专属组件回归测试（`src/renderer/src/components/Composer.goalToggle.test.tsx`）**：
   - 验证不支持场景（`goalCapable=false, goalActive=false`）：＋ 菜单中不包含 Goal 设置项；
   - 验证支持场景（`goalCapable=true`）：＋ 菜单中正常渲染 Goal 设置项且点击触发切换；
   - 运行测试：
     ```bash
     npx vitest run src/renderer/src/components/Composer.goalToggle.test.tsx
     ```
     结果：`2 passed (2)`。
2. **移动端组件测试（`mobile/src/pages/SessionPage.goalMode.test.tsx`）**：
   - 验证当 `capabilities.goal = false` 时，移动端 ＋ 菜单中不渲染「目标模式」行，而「计划模式」行仍然正常保留（对照组有效）；
   - 验证 `capabilities.goal = true` 时正常开启与切换；
   - 运行测试：`4 passed (4)`。

### 5.2 静态类型与规范检查

- 桌面端 Web 类型与 Hooks 检查：
  ```bash
  npm run typecheck:web
  ```
  结果：`hooks-guard: OK（482 个文件）`，0 错误。
- 移动端 TypeScript 编译检查：
  ```bash
  npx tsc --noEmit -p mobile/tsconfig.json
  ```
  结果：0 错误。

---

> [← 返回总览](../index.md)
