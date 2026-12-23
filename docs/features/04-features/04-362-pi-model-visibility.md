# 4.362 Pi 引擎模型展示管理（模型隐藏）双端接入（`piHiddenModels` · 增量 delta 写入 · 桌面 `PiModelVisibility` · 手机表驱动路由）

> 2026-12-22 演进：本文所述的 `PiModelVisibility` 适配器、`HIDDEN_MODELS_DELTA_PATCH` 与 `piHideHint` 已删除，Pi 与 opencode / omp / Kimi / DSH / Codex / Antigravity 统一收口到 [04-402-all-engine-model-visibility-shared-and-dual-end.md](04-402-all-engine-model-visibility-shared-and-dual-end.md) 的 manifest 规格表 + 桌面 `EngineModelVisibility` + 共享 `resolveHiddenModelsDeltaPatch`；以下保留 2026-11-19 当次接入的历史记录。

> 2026-11-19 落地：用户提出「pi 引擎设置也需要有模型隐藏功能，这个很多引擎都有，是复用的组件吗」。判据：**功能设计遗漏补齐** —— 模型展示管理（隐藏黑名单）此前只按 opencode / omp「两栏」规划：`HiddenModelField` 的 `Extract` 联合只有两个键、`ModelVisibilitySpec.deltaField` / `hintKey` 只有两个成员、手机端抽屉 `onPersist` 是「omp ? omp : opencode」二元三元。Pi 目录（`get_available_models` 活会话/只读探针）早已有完整模型列表，设置卡却只把前 12 个模型名当芯片预览，Composer / 赛马 / 定时任务的 Pi 模型下拉恒为全量。**组件本身确为复用**（`ModelVisibility` / `ModelVisibilitySheet` / `hiddenModelSlugs` / `mergeHiddenModelsDelta` / `HIDDEN_MODEL_FIELDS` 均未新增第二份实现），缺的只是「第四栏」在各层的登记位与一处二元分支。

- **关联文档**：[04-402-all-engine-model-visibility-shared-and-dual-end.md](04-402-all-engine-model-visibility-shared-and-dual-end.md)（2026-12-22 全引擎共享化收口）、[04-10-settings.md](04-10-settings.md)（引擎卡片与模型展示管理总述）、[04-12-engine-layer.md](04-12-engine-layer.md)（引擎目录与能力面）、[04-337-model-list-unified-reuse.md](04-337-model-list-unified-reuse.md)（模型列表单一真源）、[04-96-mobile-settings-categories-and-engine-defaults.md](04-96-mobile-settings-categories-and-engine-defaults.md)（手机端设置分类）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **涉及核心文件**：`src/shared/domain/settings.ts`、`src/shared/engines/pi.manifest.ts`、`src/shared/modelCatalog.ts`、`src/shared/engineModelCatalog.ts`、`src/shared/remote.ts`、`src/main/config/settings.ts`、`src/main/engine/engineCatalogFacade.ts`、`src/main/remote/settingsProjection.ts`、`src/main/remote/rpcSettingsPatch.ts`、`src/renderer/src/components/SettingsPi.tsx`、`src/renderer/src/i18n/domains/settings.ts`、`mobile/src/rpc/protocol.ts`、`mobile/src/pages/SettingsPage.tsx`、`mobile/src/i18n/{types,zh,en}.ts`。

---

## 一、共享层：读语义查表、写语义发增量（单一真源）

- **设置字段**：`src/shared/domain/settings.ts` 增 `piHiddenModels: string[]`；`src/main/config/settings.ts` 补 `DEFAULTS`（`[]`）与 `migrate()` 形状过滤（非字符串条目丢弃、缺省 `[]`），与 opencode / omp 两栏完全同构。
- **引擎登记**：`src/shared/engines/pi.manifest.ts` 声明 `hiddenModelField: 'piHiddenModels'` 与 `modelVisibilitySpec: { field: 'piHiddenModels', deltaField: 'piHiddenModelsDelta', hintKey: 'piHideHint' }`。读表 `HIDDEN_MODEL_FIELDS` / `MODEL_VISIBILITY_SPECS` 由 manifest 派生，故 `src/shared/modelCatalog.ts` 只需把 `HiddenModelField`、`ModelVisibilitySpec.deltaField`、`ModelVisibilitySpec.hintKey` 三个类型联合扩到 pi —— **不新增逐引擎 if 分支**。
- **写语义（增量）**：`src/shared/remote.ts` 的 `HiddenModelsCarrier.piHiddenModels`、`hiddenModelsChanged` 第三项比较、`HiddenModelsDeltaPatch.piHiddenModelsDelta`、`resolveHiddenModelsDeltaPatch()` 的**剥离 + 对权威当前值合并**（命令字段绝不落盘），以及读投影 `PublicSettings.piHiddenModels`（恒下发 `[]`，`undefined` 才表示「旧桌面无此功能」→ 手机端只读）与 `PublicSettingsPatch` 白名单同步。
- **默认模型**：`src/shared/engineModelCatalog.ts` 的 `engineModelDefault` 对 `pi-probe` 从「目录首项」改为「目录里**首个未被隐藏**的模型」——否则隐藏首项后新会话/赛马默认仍指向被隐藏模型。

## 二、主进程：选择面过滤与管里面全量两面并存

- `src/main/engine/engineCatalogFacade.ts`：`BuildContext` 增 `hiddenPi`（`hiddenModelSlugs(settings, 'pi')`）；pi 段 `models`（**选择面**）按黑名单过滤，同时另出 `visibility.rows`（**管理面**，**不过滤**，含 `slug` / `providerID` / `providerName` / `label` / `contextWindow`）—— 与 opencode / omp 的双面语义对齐（手机端抽屉必须能看到「刚隐藏的那一行」才能再显示回来）。
- `src/main/remote/settingsProjection.ts`：`toPublicSettings` 恒投影 `piHiddenModels: s.piHiddenModels ?? []`（条件展开会让「旧桌面 + 新手机端」退化成永久只读）。
- `src/main/remote/rpcSettingsPatch.ts`：`sanitizeRemotePublicPatch` 的 delta 形状校验循环纳入 `piHiddenModelsDelta`（形状非法 → `-32602` 拒绝且不落库；整表 `piHiddenModels` 写入仍被忽略，防跨端整表覆盖抹掉对方改动）。
- **副作用零新增分支**：`rpcHandler.applyHiddenModelsSideEffects` 已按 `hiddenModelsChanged` 判据作废聚合目录缓存 + 逐会话重推 runtime，pi 栏写入自动走同一条链。

## 三、桌面渲染层：复用 `ModelVisibility`，删掉芯片预览

- `src/renderer/src/components/SettingsPi.tsx`：Pi 卡内原「前 12 个模型芯片 + `+N`」预览整体替换为新增导出 `PiModelVisibility`（`PiConfigModelView[]` → `VisibilityRow[]`，`hint` 取 `piHideHint`，`onPersist` 只发 `piHiddenModelsDelta` 增量）。列表交互仍由 `SettingsEngineCards.ModelVisibility` 承载（provider 折叠分组、眼睛开关、全隐/全显、搜索）。
- **其它模型面零改动**：Composer 选择器、`Ctrl+M` 循环、赛马角色默认、定时任务、子代理角色均经 `enumerateEngineModelOptions` / `hiddenModelSlugs` 共享件过滤，黑名单一旦落库即全端生效（`modelPickerFallback` 亦已按引擎查表）。
- **i18n**：`src/renderer/src/i18n/domains/settings.ts` 增 `piHideHint`（zh「隐藏不常用的模型 — 不修改 `~/.pi`。」/ en 同义）。

## 四、手机端 PWA：抽屉零改动，路由改表驱动

- `mobile/src/rpc/protocol.ts`：`PublicSettings.piHiddenModels?: string[]`（与桌面投影同形）。
- `mobile/src/pages/SettingsPage.tsx`：① `applyPublicSettingsPatch` 先剥离 `piHiddenModelsDelta` 命令字段，再按 `mergeHiddenModelsDelta` 做本地乐观合并（与服务端 `resolveHiddenModelsDeltaPatch` 同口径）；② 抽屉 `onPersist` 的「omp ? omp : opencode」二元三元改为 `HIDDEN_MODELS_DELTA_PATCH: Record<ModelVisibilitySpec['deltaField'], (delta) => PublicSettingsPatch>` 表驱动 —— **新增引擎只要扩类型联合，漏登记即编译期报错**，不再靠手写分支。
- 抽屉本体（`mobile/src/components/ModelVisibilitySheet.tsx`）**零改动**：规格来自 `modelVisibilitySpec(engine)`，Pi 分类下自动出现「模型展示」入口行、`显示 a / b` 计数与 `piHideHint` 提示。
- **i18n**：`mobile/src/i18n/{types,zh,en}.ts` 三处同增 `piHideHint`（`MobileTranslations` 接口 + zh + en，双端措辞一致）。

## 五、测试与验证

- **新增/更新用例**：`src/shared/modelCatalog.test.ts`（`HIDDEN_MODEL_FIELDS.pi` / `modelVisibilitySpec('pi')`）、`src/shared/engineModelCatalog.test.ts`（隐藏首项后默认落到下一可见项）、`src/shared/remote.hiddenModels.test.ts`（第四栏 hunk：变更判定 / 剥离 / 合并 / 删空落 `[]`）、`src/main/remote/settingsProjection.test.ts`（缺省恒下发 `[]`、各栏互不套用）、`src/main/remote/rpcHandler.settingsPatch.test.ts`（增量合并 / 非法形状 `-32602` / 真变化才重推 runtime 并广播）、`src/main/remote/remoteService.filterHiddenModels.test.ts`（三引擎参数化，当前模型命中仍保留）、`src/main/engine/engineCatalogFacade.test.ts`（隐藏项不进 `models` 但仍在 `visibility.rows`）、`src/main/app/updateSettings.test.ts`（`piHiddenModelsDelta` 落成 `piHiddenModels` 且从 patch 剥离）、`src/renderer/src/components/SettingsPi.test.tsx`（提示文案 / 点眼睛只发 pi 增量 / 隐藏项仍在管理列表）、`Composer.hiddenModels.test.tsx` 与 `useEngineCatalogs.hiddenModels.test.tsx`（选择器与 `Ctrl+M` 过滤）、`mobile/src/pages/SettingsPage.hiddenModels.test.tsx`（Pi 分类入口、抽屉切换、双端同步）；会话/引擎夹具补 `piHiddenModels: []`。
- **验证**：`npm run typecheck` 四段（node / web / mobile / tests）与全链静态门禁（`check-reuse` / `arch-budget` / `rpc-wire-parity` / `contract-verify` 等）exit 0；定向 Vitest **21 文件 / 366 例** + Pi 目录专项 **15 文件 / 184 例**全绿；按契约 417 **未跑全量**。
- **待用户实测**：① 设置 → 引擎 → Pi 卡片出现「模型展示」列表，可按 provider 折叠并逐行隐藏；② Pi 会话 Composer / `Ctrl+M` / 赛马 / 定时任务模型下拉同步过滤（当前在用模型保留回显）；③ 手机端 Pi 分类下「管理展示的模型」抽屉可切换并与桌面双向同步；④ 重启后隐藏态持久，`~/.pi` 未被改写。
- **行为口诀**：**「隐藏只影响本程序内的选择器，不碰 `~/.pi`；读按引擎查表、写按栏发增量；新增引擎靠类型联合 + 表驱动在编译期兜底」**。
