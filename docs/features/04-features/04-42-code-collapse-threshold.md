# 4.42 AI 回答代码块自动折叠行数阈值可配置（2026-08-18）

- **定位**：代码块一键复制（§4.31）和桌面壳层聊天 UX（§4.41）章节都把「超过 4 行默认折叠到 4 行高度」作为既定行为写进文档，**但折叠阈值（4 行）是写死在 `MdCodeBlock.tsx` 里的硬编码常量**（`COLLAPSE_LINES = 4`），用户在设置里没有任何入口可以调整——AI 回答里的代码块动辄 30~200 行，4 行阈值的折叠效果对短回答完全无效、只对超长代码强制折叠，但用户的实际场景中希望「短代码不折叠（≤N 行）、长代码（>N 行）才折叠」，且 N 应当可调。属「代码块折叠行为只按固定阈值规划、未按可配置阈值规划」的功能设计补齐（用户提请：AI 回答的长代码自动折叠，在设置-通用里加一项，可以自定义多少行代码才触发自动折叠，默认 20 行）。
- **行为**：
  - 新增设置项 `settings.codeCollapseThreshold`（number，默认 20，0 = 永不折叠，范围 0–200）。
  - AI 回答中所有经 ReactMarkdown 渲染的围栏代码块按该阈值判断是否自动折叠：`lines.length > threshold` 才进入折叠态；`threshold = 0` 关闭折叠。
  - 折叠后始终显示前 4 行作为预览（`PREVIEW_LINES = 4`，视觉预览行数与阈值本身解耦），点击头部 chevron / 底部「展开剩余 N 行」按钮可展开/收起。
  - 阈值变更后**所有现有 AI 回答中的代码块立即生效**（`useChatStore` 订阅响应式重渲染），无需刷新或重新生成。
  - 覆盖面与 §4.31 一致：`MessageItem.tsx`（主聊天 + Plan 卡片预览 + 弹窗预览）+ `PlanDocPanel.tsx`（右侧 Plan 文档预览）+ `race/RaceView.tsx`（赛马审计失败报告）——侧边聊天复用 MessageItem 渲染链同步生效。
- **设置 UI（设置 → 通用 → 代码折叠行数）**：
  - 数字输入框（`inputMode="numeric"`），与「回合看门狗」同款 `Section` + draft 模式（`collapseDraft`）：blur/Enter 触发 `saveCollapse`，clamp 到 0–200 取整，空值/非法值回退默认 20。
  - 提示文案明示 0 = 不折叠、避免误以为 0 是「无意义输入」。
  - i18n 新增 `codeCollapseThreshold`（代码折叠行数 / Code collapse lines）+ `codeCollapseThresholdHint`（AI 回答中代码块超过该行数时自动折叠；0 = 不折叠。/ Auto-collapse code blocks in AI responses when they exceed this many lines; 0 = never collapse.）
- **实现**：
  - `src/shared/types.ts` `AppSettings` 接口新增 `codeCollapseThreshold: number` 字段，JSDoc 注释。
  - `src/main/config/settings.ts` `DEFAULTS` 新增 `codeCollapseThreshold: 20`；`migrate()` 新增消毒：`typeof number && isFinite` → clamp 到 0–200 取整，非法值回退默认。
  - `src/renderer/src/components/SettingsView.tsx` `GeneralPane` 新增 `collapseDraft` 状态 + `saveCollapse` 提交逻辑（与 `engineTurnTimeout` 同款 draft 模式），新增 `<Section>` 块。
  - `src/renderer/src/components/MdCodeBlock.tsx` 移除硬编码 `COLLAPSE_LINES`，改为 `useChatStore(s => s.settings?.codeCollapseThreshold ?? 20)` 读取；保留 `PREVIEW_LINES = 4` 作为折叠后预览行数（视觉常量，与阈值解耦）；`canCollapse` 条件改为 `threshold > 0 && lines.length > threshold`。
- **设计权衡**：
  - **预览行数（4）写死 vs 阈值联动**——预览行数 4 行在 12.5px 字号下约 78px 高度（`4 × 1.55 × 12.5`），刚好覆盖「展示片段 + 不抢眼」的设计意图。把它与阈值联动会让阈值大时预览很长、阈值小时预览仍可能比阈值更长，行为不可预测，故解耦。
  - **0 = 关闭 vs 仅暴露数字**——0 是用户最直观的「关」语义，且与「回合看门狗 0 = 关闭」「自动压缩 0 = 关闭」一致；避免新增独立 boolean 开关。
  - **clamp 上限 200**——200 行足够覆盖任何实际代码块（再长也已溢出聊天气泡），保护 UI 不被极端值撑爆。
- **验证**：
  - `npm run typecheck` 双配置（node + web）通过。
  - 设置默认值 20 走完 migrate 路径：老 settings.json 无该字段 → migrate 落默认值 20；老 settings.json 有非法值（NaN / 负数 / >200）→ clamp 到合法区间。
  - 阈值 0：所有代码块不折叠、底部展开按钮不渲染。
  - 阈值 20：≤20 行不折叠、>20 行默认折叠显示 4 行预览。
  - 阈值调整即时生效：设置 → 改 20 → 60 → 0，已渲染对话里的代码块同步切换折叠态。

> [← 返回总览](../index.md)
