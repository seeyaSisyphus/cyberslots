# 4.436 双端「跟随默认」文案收口：引擎默认与思考深度直接显示实际解析值

> 代码提交：`2c3e8607b`（27 文件 / +921 −215）

## 判据

「跟随默认 / 跟随引擎默认」这类占位文案把「用户没有显式选」当成了结果本身来展示：设置页与底栏都在说「跟随默认」，却始终不告诉用户**当前真正生效的是哪个模型、哪一档思考深度**；更糟的是陈旧配置（引擎已不支持该 `effort`、桶目录已换）仍被当成有效候选渲染出来，用户以为它在生效。本批按四个面统一收口：① 会话思考深度（桌面 + 手机）② 引擎设置页默认（桌面 + 手机）③ Antigravity 预热通道（桌面 + 手机）④ Pi 空目录提示。

判据结论：**属功能设计遗漏补齐与多入口口径收口**（显示口径缺失 / 陈旧配置未归一 / 同一配置的多入口展示不一致），不是纯代码 bug，不新增任何协议能力，也不改动主进程下发语义。

## 1. 会话思考深度：没有实际档位就显示 `—`

**桌面（`composerBarLayout.ts` / `composer/EffortPicker.tsx` / `composer/ComposerBars.tsx`）**

- `formatComposerEffortDisplay` 在 `resolvedEffort.explicit === false` 时返回 `—`，不再返回 `t('effortFollowDefault')`；`resolvedEffort` 为空仍返回 `''`（保持「没有思考深度面」）。
- `EffortPicker` 的 `displayLabel` 同理：`spec.followDefaultLabel && !explicit` 时显示 `—`，`previewLabel` 仍按悬停/拖动档位显示预览。
- `EffortSlider` 的 `aria-valuenow` 在 `valueText === '—'` 时不再下发（读数与视觉一致），原 `followDefault` 分支保留。

**手机（`components/EffortPicker.tsx` / `components/SessionToolbar.tsx` / `pages/session/useSessionComposerLayout.ts` / `hooks/useMobileSideChatBarLayout.ts`）**

- 删除协议中根本不存在的 `thinking.defaultEffort` 死分支，以及 `claude-static → high` 的硬编码猜测（二者都会在 `thinking.current` 为空时凭空调出「看起来有档位」的标签）。
- `thinking.current === ''` 时统一返回 `label: '—'` 且 `value: ''`；`followDefault` 提交语义不变（点击仍下发清空，不伪造档位值）。
- 单档引擎同样遵守：**单档但引擎未报当前档时显示 `—` + 单档提示**，不拿值域里的唯一值冒充「实际在用」。

## 2. 引擎设置页默认：陈旧 effort 归一 + 两类清除入口

桌面 `SettingsView.tsx` 与手机 `SettingsPage.tsx` 统一接入 `resolveEngineTargetDefaults`（`unknownEffortPolicy: 'fallback-when-supported'`）：陈旧或引擎不支持的 `effort` 按当前模型值域钳位 / 回落默认档，不再强塞进候选项冒充有效值。

同时修掉「覆写清不掉」的两个入口：

- **显式冗余覆写**：`onChange` 的「同值不写」guard 原先只比较解析后的展示值，导致用户当初写死的那份覆写恰好等于默认项时，再次选择同一项会被 guard 吞掉、永远写不回 `''`。现在 guard 同步核对原始 `def.modelId` / `def.effort`，命中即写 `''` 清除。
- **默认值不可解析**：旧桌面宿主缺 `defaultModelId`、或目录拉取失败 / 为空时，仍为已有旧覆写保留一个 `'' → '—'` 的清除入口（先清覆写，再谈回退）。
- 顺手清掉 `SettingsPage.tsx` 中未使用的 `effectiveModel`（lint 告警）。

## 3. Antigravity 预热通道：以 `resolveWarmupChannelSelection` 为唯一真值

**共享层 `src/shared/antigravityWarmup.ts` 新增三个纯函数**

- `resolveWarmupChannelUiState`：把「通道配置 + 目录桶 + 默认档」收敛成 UI 唯一真源（选中模型、档位、候选、是否空桶、清除入口可用性）。
- `normalizeWarmupChannelModelId` / `normalizeWarmupChannelEffort`：把「选中桶内首个模型 / 选中该模型默认档」归一为写 `''`，从源头避免把等价于默认的冗余覆写落盘。

**双端面板（`AntigravityWarmupSection.tsx` / `mobile/src/components/settings/AntigravityWarmup.tsx`）**

- 严格以 `resolveWarmupChannelSelection` 的返回值为真值，不再把不支持的陈旧 `chCfg.effort` 混进候选。
- 选回桶内第 1 个模型或其默认思考档时自动归一写 `''`（避免「设过又设回默认」留下冗余覆写、日后目录一变就显示成失效档位）。
- 空桶 / 全隐藏 / 缺 `defaultEffort` 一律显示 `—`，不再出现「自动选该桶首个模型」「跟随模型默认」这两句会误导人的占位文案；空桶但存在旧覆写时仍保留 `'' → '—'` 清除入口。
- 多账号且处于自动态（未锁模型）时新增 `antigravityWarmupActiveSlotHint` 提示，明说当前按哪个账号的目录解析、其余勾选账号预热时按各自可用模型解析。

## 4. Pi 空目录提示

`piCatalogEmpty` 文案从「拉取前新会话跟随引擎默认模型」改为「拉取前默认模型尚未读取」——不预设一个用户看不到的默认值。

## 关键文件

- **共享层**：`src/shared/antigravityWarmup.ts`、`src/shared/antigravityWarmup.test.ts`。
- **桌面**：`src/renderer/src/components/SettingsView.tsx`、`src/renderer/src/components/AntigravityWarmupSection.tsx`、`src/renderer/src/components/composer/{EffortPicker,ComposerBars}.tsx`、`src/renderer/src/components/composer/useModelPicker.ts`、`src/renderer/src/components/composerBarLayout.ts`、`src/renderer/src/i18n/domains/{antigravity,settings,misc}.ts`。
- **手机**：`mobile/src/pages/SettingsPage.tsx`、`mobile/src/components/{EffortPicker,SessionToolbar}.tsx`、`mobile/src/components/settings/AntigravityWarmup.tsx`、`mobile/src/pages/session/useSessionComposerLayout.ts`、`mobile/src/hooks/useMobileSideChatBarLayout.ts`、`mobile/src/i18n/{types,zh,en}.ts`。
- **回归锚点**：`src/renderer/src/components/SettingsView.engineDefaults.test.tsx`（新建）、`src/renderer/src/components/AntigravityWarmupSection.test.tsx`、`mobile/src/pages/SettingsPage.engineDefaults.test.tsx`、`mobile/src/components/settings/AntigravityWarmup.test.tsx`、`mobile/src/components/SessionToolbar.{effortFollowDefault,singleEffort,subagents}.test.tsx`、`src/shared/antigravityWarmup.test.ts`。

## 验证

- 定向 `npx vitest run` **11 文件 / 128 例全绿**（含新增反例：陈旧不支持 `effort` 钳位、选回首模型归一空串、空桶显示 `—` 与清除入口、`explicit=false` 返回 `—`）。
- 本会话 27 个改动文件 `oxlint --type-aware` **0 警告 0 错误**；`hooks-guard` / `check-engine-literals` / `arch-budget-guard` / `check-deps` / `check-reuse` 通过；增量 `tsc`（web / mobile / tests）对本会话改动文件零错误（node 段仅报并行会话文件 `src/main/ipc/race.battleReportSave.test.ts` 的 2 处错误，未触碰）。按契约 417 **未跑全量**。
- **待用户实测**：① 桌面底栏对 Claude 会话在未显式选过思考深度时显示 `—`，拖动滑轨仍能正常下发档位；② 手机端设置 → 引擎默认切到某模型后，思考档显示该模型的实际档位而不是「跟随默认」；③ 设置 → Antigravity 预热的空桶通道显示 `—`，选回首个模型后配置里不残留冗余 `modelId` / `effort`。
