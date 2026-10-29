# 4.340 移动端赛马设置引擎搜索占位符与角色配置药丸文本渐变羽化（消除硬省略号 · 搜索引擎占位分流 · MobileSelect textOverflow="fade"）

## 背景与用户诉求

用户在手机端「设置 → 赛马」查看各角色默认配置并点击引擎选择器时附两张截图反馈：
1. 「怎么引擎菜单里 placeholder 是搜索模型？」—— 抽屉标题为「裁判 · 引擎」，搜索框占位文本却显示为「搜索模型…」。
2. 「而且主页里全是省略号，还不如不要省略号多显示一个字，结尾用渐变」—— 角色卡各角色行（A/B/C/裁判/执行者/审计/初审）的 3 列密集网格（引擎 / 模型 / 思考深度）内，几乎所有药丸（如 `Oh My ...`、`Gemini 4 A...`、`Kimi C...`、`kimi/k3.1-...`、`DeepSe...`、`DeepSeek-V...`）都被生硬截断为 `...` 省略号，极影响可读性。

## 根因与定性

**属功能设计遗漏与多列密集网格交互体验收口，非纯代码实现 bug。**

1. **通用选择抽屉占位符未分流**：`SelectSheet`（`mobile/src/components/SelectSheet.tsx`）初期主要承接模型选择场景，未显式传 `searchPlaceholder` 且选项 $\ge 7$ 项自动启用搜索时，无条件兜底 `t('modelSearchPlaceholder')`（`搜索模型…`）；赛马发令、调整与设置各角色在选引擎时均未显式传 `searchPlaceholder`，导致引擎列表打开后占位符与标题严重脱节。
2. **多列密集网格内 `truncate` 省略号空间挤占**：
   - 手机端屏幕宽度有限（360~400px），卡内 3 列网格分配给各选择药丸的宽度仅 60~100px。
   - `MobileSelect` 触发按钮内部使用了标准的 CSS `.truncate`（`overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`）。
   - `text-overflow: ellipsis` 强制在行尾为 `...` 预留约 18px 空间，文本只要稍超出边界，就会被提前剥离 2~3 个可见字符并替换为三点省略号，导致整版密密麻麻全是 `...`。

## 落地细节

### 1. 搜索引擎占位符双端齐备与智能分流（契约 206）

- **双端 4 处齐备新增 `engineSearchPlaceholder`**：
  - 手机端：`mobile/src/i18n/types.ts`、`zh.ts`（`搜索引擎…`）、`en.ts`（`Search engines…`）。
  - 桌面端：`src/renderer/src/i18n/domains/settings.ts`（同步补齐 zh 与 en，守卫 `test/i18nParity.test.ts` 通过）。
- **`SelectSheet` 智能推导 + 显式透传**：
  - 未显式传 `searchPlaceholder` 时，若 `title` 包含 `t('engine')`（或 `engine`），自动推导为 `t('engineSearchPlaceholder')`，否则回落 `t('modelSearchPlaceholder')`。
  - 在 `RaceSettingsPanel`、`RaceFireSheet`、`RaceTuneSheet` 的引擎选择抽屉显式透传 `searchPlaceholder={t('engineSearchPlaceholder')}`，模型抽屉显式透传 `searchPlaceholder={t('modelSearchPlaceholder')}`。

### 2. 药丸截断风格解耦：`textOverflow="fade"` 渐变羽化（契约 490）

- **`MobileSelectProps` 扩展 `textOverflow?: 'truncate' | 'fade'`**：
  - 默认保持 `'truncate'` 向后兼容存量单测与各页面调用。
  - 当为 `'fade'` 时，触发按钮内部文本 `span` 挂载 `.fade-text-right`（`mobile/src/styles/index.css`：`overflow: hidden; white-space: nowrap; mask-image: linear-gradient(to right, #000 calc(100% - 14px), transparent 100%)`）。
- **密集网格体验升级**：
  - 文本不再因硬省略号提前损失 18px 宽度，可贴满可用宽度展示，平滑多露 1~3 个字（如 `Oh My Pi`、`Kimi Code`、`DeepSeek-V3` 均可完整或接近完整呈现）；
  - 仅在最右侧 14px 区域自然透明渐隐，右侧 ChevronDown 箭头在 span 外部不受 mask 影响，保持绝对清晰；
  - 未溢出的短文本（如 `high`、`max`、`Codex`、`—`）落在左侧 100% 实色区，零淡出损失。
  - 在 `RaceSettingsPanel.tsx` 的各角色行（引擎 / 模型 / 思考深度）以及策略选择下拉中全量接入 `textOverflow="fade"`。

## 验证与门禁

1. **定向单测**：
   - `mobile/src/components/SelectSheet.test.tsx` 新增 2 组用例：
     - 未显式指定占位符时按 title（引擎 vs 模型）智能分流搜索框 placeholder；
     - `textOverflow="fade"` 渲染 `.fade-text-right`，默认保持 `.truncate`。
   - `test/i18nParity.test.ts` 6 例全绿（双端一致性与端内 zh/en 一致性）。
   - `mobile/src/components/RaceFireSheet.*.test.tsx` 29 例全绿。
2. **类型检查与门禁**：
   - `npm run typecheck:mobile`、`npm run typecheck:tests` 零错误。
   - `node scripts/ui-guard.mjs` 9 项门禁全过。
   - `node scripts/scope-guard.mjs --check` 检查通过。

> [← 返回总览](../index.md)
