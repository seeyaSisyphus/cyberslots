# 4.440 赛马审计角色预设全量实时保存与「待补全」拦截

> 代码提交：`8a45570dd`（22 文件 / +1446 −342）

## 判据

审计角色预设管理器把「编辑」当成一次事务：必须点「保存」才落盘，关窗还会弹未保存确认；同时落盘层（`sanitizeAuditRolePresets` / `resolveEffectiveAuditRolePresets`）把「标题或提示词为空」的自定义预设直接当非法数据丢弃，槽位引用随之被 `sanitizeAuditorPresetIds` 踢回内置 `builtin:general`。结果是两条互相咬合的体验断裂：① 用户改完不点保存就关窗，改动静默丢失；② 想把某个自定义角色先建出来、稍后再写提示词，预设会当场消失（连刚建的空条目都不留），并且已选中它的审计槽位会悄悄换成另一个角色，发起赛马时用户并不知道跑的是谁。

判据结论：**属功能设计遗漏补齐（存储与可用性耦合、缺少在途编辑态）** —— 预设的「能否被赛马使用」被错误地写进了「能否被保存」里，且没有任何消费面把「这个角色还不完整」告诉用户。本批把两者解耦：设置里允许存在未写完的自定义预设，消费面统一判为「待补全」并阻断发起，而不是删除数据或静默替换。

## 1. 存储与可用性解耦（`src/shared/raceAuditRoles.ts` 单一真源）

新增四个纯函数，双端所有消费面只许消费它们，不得各自硬编码判据：

- `isAuditRolePresetComplete(preset)`：内置预设恒为可用（名称/提示词清空即回落默认文案）；自定义预设必须**同时**具备非空 `name` 与非空 `focusPrompt`。
- `auditRolePresetDisplayName(preset, unnamedLabel, fallbackId)`：空名称统一显示「未命名角色」，不再把 `id` 或空串直接铺到界面上。
- `buildAuditRolePresetOptions(presets, { currentId, unnamedLabel, incompleteBadge, disabledIds })`：构造下拉项，**未选中的**待补全项置灰禁选并追加 `（待补全）` 标注；`disabledIds` 继续承担「同一预设已被其他槽位占用」的禁选。
- `buildAuditRolePickerState(...)` / `canPickAuditRolePreset(...)`：单槽位选择器展示模型（保留已选中项并带 `incomplete` 标记）与切换守卫（切到别的预设必须已补全，切回自身恒允许）。

落盘口径同步放宽：

- `sanitizeAuditRolePresets` 保留空白/待补全自定义项（仍计入 20 条上限），只丢弃非法 ID 与非法引擎绑定；`resolveEffectiveAuditRolePresets` 不再过滤待补全项。
- `sanitizeAuditorPresetIds` 保留已有引用 —— 清空名称或提示词后，槽位不再被悄悄踢回 `builtin:general`。
- `mergeRaceSettingsPatch` 复用 `sanitizeAuditRolePresets`，无需改动即接收空白条目。

## 2. 全量实时保存控制器（`src/shared-ui/hooks/useRaceAuditRolePresetController.ts`）

- 文本修改（名称 / 简介 / 专注提示词）实时更新界面，并按 `AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS = 250` 防抖提交；`flushPending()` 在切项、关窗、卸载与 `resetAll` 时立即执行，杜绝「刚打完字就关窗」丢改动。
- 模型绑定（引擎 / 模型 / 思考深度）选择即提交，不进防抖队列。
- 「新建自定义」生成全空预设并**立即落盘**；若已存在完全空白的自定义预设则直接聚焦复用它，不白占一个槽位。
- 外部 props 重渲染不得用旧值覆盖仍在途的本地编辑；删除某条预设时先取消该条的待发防抖，避免回写把已删条目复活。
- `useRaceAuditorSelectionController`：扩容到 2/3 路审计时跳过待补全预设；显式传入的待补全选中项保留展示；禁止把槽位切换到待补全预设。

## 3. 双端管理页（`AuditRoleManagerDialog.tsx` / `MobileAuditRoleManagerSheet.tsx`）

- 去掉「保存」按钮、未保存圆点与关闭确认——实时保存后它们既没有承载物也会误导。
- 空白自定义项立即出现在列表里，显示「未命名角色」+ 柔和「待补全」徽标，可直接删除。
- 编辑区对不完整预设展示中性「待补全」提示（`raceAuditRoleIncompleteHint`），不使用红色 `role="alert"` 报错态（这是还没写完，不是错误）。
- 新增 `initialPresetId`：从发起面板 / 设置页的「去补全」直达目标预设，而不是把用户丢在列表首项。

## 4. 选择器与全消费面拦截

- 选择器（`AuditRolePicker.tsx` 桌面、`RaceRoleConfigList.tsx` 手机）：未选中的待补全预设置灰禁选并标注；已选中项若变不完整，触发器保留显示并带「待补全」徽标（`data-audit-preset-picker-incomplete`）。
- 发起拦截：`RaceSetup.tsx` 的 `canSubmitFire` 与 `RaceFireSheet.tsx` 的 `canFire` 显式与 `!incompleteAuditorPreset` 合取，并在其中一处给出的拦截提示中附「去补全」直跳该预设（`data-race-setup-audit-incomplete` / `data-mobile-fire-audit-incomplete`）；手机端另在提交早退处 `showToast` 提示原因。
- 设置页提醒与直达：`SettingsRace.tsx`（`data-race-settings-audit-incomplete`）、`RaceSettingsPanel.tsx`（`data-mobile-settings-audit-incomplete`）在默认审计预设不完整时展示提醒，并提供「去补全」按钮打开管理器并定位该预设。
- 调参弹窗（`RoleTuneDialog.tsx` / `RaceTuneSheet.tsx`）：禁选待补全预设，并通过共享 helper 收敛掉各处重复的禁用 / 标注计算（两个文件体量同步下降，`arch-budget-guard` 基线可收紧）。

## 5. i18n

双端新增 `raceAuditRoleUnnamed` / `raceAuditRoleIncompleteBadge` / `raceAuditRoleIncompleteHint` / `raceAuditRoleLaunchIncompleteHint` / `raceAuditRoleGoComplete`；`raceAuditRoleSaveHint` 改为「所有修改都会实时自动保存」，`raceAuditRoleModelUnset` 由「未绑定（跟随默认）」收为「未绑定」（去「跟随默认」占位措辞）。

## 关键文件

- **共享层**：`src/shared/raceAuditRoles.ts`（判据与展示 helper）、`src/shared/raceSettings.ts`（复用既有消毒，无改动）。
- **共享 Hook**：`src/shared-ui/hooks/useRaceAuditRolePresetController.ts`、`src/shared-ui/hooks/useRaceAuditorSelectionController.ts`。
- **桌面**：`src/renderer/src/components/race/AuditRoleManagerDialog.tsx`、`AuditRolePicker.tsx`、`RaceSetup.tsx`、`RoleTuneDialog.tsx`、`src/renderer/src/components/SettingsRace.tsx`、`src/renderer/src/i18n/domains/race.ts`。
- **手机**：`mobile/src/components/race/MobileAuditRoleManagerSheet.tsx`、`RaceRoleConfigList.tsx`、`mobile/src/components/RaceSettingsPanel.tsx`、`RaceFireSheet.tsx`、`RaceTuneSheet.tsx`、`mobile/src/i18n/{zh,en,types}.ts`。
- **回归锚点**：`src/shared/raceAuditRoles.test.ts`、`src/shared-ui/hooks/useRaceAuditRolePresetController.test.tsx`、`src/shared-ui/hooks/useRaceAuditorSelectionController.test.tsx`、`src/renderer/src/components/race/AuditRoleManagerDialog.test.tsx`（新建）、`mobile/src/components/race/MobileAuditRoleManagerSheet.test.tsx`（新建）。

## 验证

定向 `vitest` 55 例全绿（上列 5 个锚点）；`arch-budget-guard`（`RaceTuneSheet.tsx` / `RoleTuneDialog.tsx` 体量下降）、`ui-guard`、`hooks-guard`、`oxlint --type-aware`（18 文件 0 警告 0 错误）通过；`race-cross-end` 接缝包 26 文件 413 例 + `check-reuse` + `check-deps` 全绿；`tsc` 四套增量（node / web / mobile / tests）通过。按契约 417 **未跑全量**。

**待用户实测**：桌面「设置 → 赛马 → 管理审计角色」新建自定义后不点任何按钮直接关窗，重开设置改动仍在；把某自定义预设的名称清空，审计槽位仍显示该角色并带「待补全」徽标，发起赛马被阻断且「去补全」直达该预设；手机端同路径（发令弹层 → 审计角色）行为一致。
