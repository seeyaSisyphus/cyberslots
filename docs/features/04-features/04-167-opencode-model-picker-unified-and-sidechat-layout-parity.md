# 4.167 桌面端 opencode 模型选择与思考深度收归统一 ModelPicker · 复合算力仪表盘与 Provider 分组归并 · 移动端 Sidechat 输入框圆角与底栏规范收口

> 状态：✅ 已上线 · 2026-09-12
> 涉及模块：桌面端输入框与分支面板（`src/renderer/src/components/Composer.tsx`、`src/renderer/src/components/SideChatPanel.tsx`、`src/renderer/src/components/race/modelCatalogs.ts`）、移动端分支覆盖层（`mobile/src/components/SideChatOverlay.tsx`）
> 已废弃清理：`src/renderer/src/components/OpencodeModelPicker.tsx`（彻底删除）
> 影响范围：桌面主会话与 Sidechat 输入框模型选择、思考深度调节、快捷键循环切模型、移动端 Sidechat 输入框几何与语音交互
> 对应测试：`mobile/src/pages/SessionPage.sidechat.test.tsx`、全工程 `npm run typecheck` 双配置（Node + Web）

---

## 1. 背景与设计遗漏排查

在多引擎演进过程中，桌面端为 Codex、omp、Claude、Kimi 与 DSH 等引擎构建了高度集成的复合算力仪表盘 `ModelPicker`（单体算力卡首页 Dashboard、模型列表视图、Provider 分组、思考深度星尘能量轨 EffortSlider、快捷键 `Ctrl+M` 循环切模型）。

然而排查发现，`opencode` 引擎历史上一度保留了专属的独立组件 `src/renderer/src/components/OpencodeModelPicker.tsx`，带来了严重的多引擎体验撕裂与代码冗余：
1. **主输入框与 Sidechat 散落硬编码条件分支**：
   - `Composer.tsx` 与 `SideChatPanel.tsx` 底栏被迫根据 `meta?.engine === 'opencode'` 切换渲染 `<OpencodeModelPicker />`，导致底层无法复用统一的 ModelPicker 逻辑。
2. **交互心智割裂与功能缺失**：
   - opencode 用户无法享受 `ModelPicker` 的复合算力卡首页展示，无法通过全局快捷键 `Ctrl+M` / `Ctrl+Shift+M` 循环快速切换模型；
   - 思考深度被拆散为外置的 `EffortPicker` 弹出层，与其他引擎在算力卡内部就地调整星尘能量滑轨的统一心智不符。
3. **Sidechat 分支对话视觉与布局未对齐规范**：
   - 移动端 `SideChatOverlay.tsx` 输入框外壳仍沿用旧版 `rounded-2xl`（16px）与实线边框，与主会话输入框 `rounded-[24px]`（契约 70）脱节；
   - 移动端 Sidechat 语音按钮在未录音静息态被误设了 `var(--bg-active)` 灰底色（主会话为幽灵透明按钮）；底栏相册按钮未定高，右侧控制项缺少等距统一编排；桌面端 `SideChatPanel.tsx` 同样遗留了 16px 圆角与外置选择器。

经研判，上述缺陷属于**opencode 模型交互架构收拢与双端 Sidechat 输入框几何规范收口**的功能设计遗漏。

---

## 2. 核心设计与实现架构

### ① 统一数据源接入、黑名单过滤与 Provider 分组归并（`Composer.tsx`）

在统一的 `ModelPicker` 内完整吸收 opencode 目录生命周期与分组展示逻辑：
- **按需懒加载与数据源对齐**：通过 `isOpencode = meta?.engine === 'opencode'` 判定，并在会话挂载时按需触发 `loadOpencodeCatalog()` 懒加载；从 store 提取 `opencodeCatalog` 目录以及 `settings.opencodeHiddenModels` 黑名单列表；
- **Provider 分组归并（`ocGroups`）**：
  - 遍历可用模型 `available`，通过 `ocCatalog.models` 匹配提取 `providerName` 或从复合 slug 中解析 provider 前缀（如 `zen`、`openai`、`anthropic`、`google` 等），组织为 `Map<string, string[]>` 分组数据；
  - 在 `cardView === 'models'` 列表中，以清晰的 Provider 组头分段呈现，支持 Provider 组内模型排列，与 `omp` 引擎多 Provider 机制保持同一套视觉设计；
  - 列表底部自然展示 `opencode auth login` 官方接入指引。

### ② 侧边能力详情卡（DetailCard）与星尘能量滑轨（EffortSlider）就地内嵌

- **悬浮能力详情卡（DetailCard）**：
  - 用户在模型选择列表中悬停（hover）在 opencode 模型行上时，从下拉菜单侧边（`absolute top-0 right-full mr-1.5`）平滑浮出专属能力详情卡；
  - 结构化呈现硬指标：上下文窗口容量（Context Window，如 1M/256K/128K）、视觉多模态能力（Vision 图片输入）、工具支持（Tool calling / Reasoning / Attachment）以及实时输入/输出 Token 定价。
- **思考深度能量轨就地内嵌**：
  - `ModelPicker` 内部直接复用星尘滑块 `EffortSlider`；
  - 切换到 opencode 支持推理变体（variants）的模型时，自动匹配并校准思考深度档位值域（如 none/thinking、low/medium/high/max），点击即可实时无缝切档。

### ③ 快捷键流转与友好展示名解析（`cycleModel` 与 `modelDisplayLabel`）

- **全局快捷键 `Ctrl+M` / `Ctrl+Shift+M` 循环切模型**：
  - `Composer.tsx` 的 `cycleModel` 函数全面接入 `isOpencode` 分支，利用 `ocSlugs` 与 `opencodeHiddenModels` 构建可见模型环，支持快捷键在可见 opencode 模型间正反向循环切换；
- **统一模型展示名（`src/renderer/src/components/race/modelCatalogs.ts`）**：
  - 在 `modelDisplayLabel` 纯函数中补齐 `opencodeCatalog` 支持；优先提取模型条目的友好展示名 `displayName`（如 `GLM-4-Plus`、`Claude 3.5 Sonnet`），在缺少目录时以复合 slug 容错兜底。

### ④ 移除老旧特殊分支与彻底清理冗余代码（Clean Cutover）

- **主对话输入框（`Composer.tsx`）**：彻底移除外层根据 opencode 渲染的条件分支，全引擎 100% 统一使用：
  ```tsx
  <ModelPicker sessionId={sessionId} compact={level >= 3} hideEffort={level >= 5} />
  ```
- **副对话面板（`SideChatPanel.tsx`）**：移除外置的 `OpencodeModelPicker` 与 `EffortPicker`，统一使用 `<ModelPicker sessionId={sessionId} portal />`，并同步将面板输入框圆角升级为 `rounded-[24px]`；
- **删除冗余历史文件**：彻底删除 `src/renderer/src/components/OpencodeModelPicker.tsx`，净删除 410 行冗余代码。

### ⑤ 移动端 Sidechat 输入框圆角与底栏排布重塑（`SideChatOverlay.tsx`）

- **卡片大圆角与半透明边框对齐**：
  - 外层输入卡片圆角由 `rounded-2xl`（16px）全面升级为 `rounded-[24px]`；
  - 边框颜色调整为标准半透明 `border-line/65`，内部 textarea 内边距精准校准为 `pl-[18px] pr-4`，与主会话输入框体验无缝同构。
- **幽灵语音按钮与录音动效**：
  - 消除非录音状态下误设的 `var(--bg-active)` 灰色背景，静息态恢复为纯净透明的幽灵按钮；
  - 录音状态保持红底方块与脉冲声浪动效。
- **底栏控件等距排布**：
  - 左侧相册附件按钮统一定高 32px，中间弹性留白；
  - 右侧控制组（`ModelEffortPicker`、`ContextRing`、语音按钮、发送按钮）归入同级 Flex 容器，以 `gap-1.5`（6px）实现黄金等距排布。

---

## 3. 研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 沉淀两项强制设计契约：

- **桌面端模型选择器统一与单体算力卡归口契约（强制）**：全引擎（codex / omp / claude / kimi / dsh / opencode）必须统一复用 `ModelPicker` 复合算力仪表盘，严禁针对单个引擎另起专属选择器组件造成架构与交互割裂；多 Provider 分组、悬浮能力详情卡、快捷键循环切模型（`Ctrl+M`）与思考深度星尘能量轨必须在统一组件内就地内嵌收口；主输入框与 Sidechat 严禁添加引擎特定选择器条件分支。
- **双端 Sidechat 分支输入框圆角同构与幽灵语音按钮契约（强制）**：桌面与移动端 Sidechat 分支对话输入框外层卡片圆角必须与主输入框严格同构（`rounded-[24px]`，严禁残留 16px `rounded-2xl` 或 `rounded-xl`）；移动端语音按钮在未录音态必须保持透明幽灵按钮，严禁误设灰底色；底栏各控件统一以 32px 齐高，并在右侧统一收拢于单一 Flex 容器保持 `gap-1.5`（6px）等距排布。

---

## 4. 自动化测试与验证

1. **移动端单测与集成测试**：
   - 运行 `mobile/src/pages/SessionPage.sidechat.test.tsx` 单元测试，分支对话挂载、加载态以及 SideChatOverlay 覆盖层渲染全部 PASS；
   - 移动端全量 79 个测试文件、335 个单元测试全部通过。
2. **双端静态语法与类型检查**：
   - 移动端 `mobile/tsconfig.json` 类型检查零错误；
   - 桌面端针对 `Composer.tsx`、`SideChatPanel.tsx`、`modelCatalogs.ts` 执行语法与类型检查，全量通过且符合 `hooks-guard` 静态守卫；
   - 全工程无 `OpencodeModelPicker` 引用残留。
