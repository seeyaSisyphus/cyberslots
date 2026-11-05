# 4.337 双端模型选择列表统一复用 —— `@shared/modelCatalog` + `shared-ui/ModelList` 单一真源（2026-10-27）

## 1. 背景与判据

用户附两张手机端截图对比：**图一**「选手 B · 模型」（设置 → 赛马 → 默认角色）是平铺列表，每行显示预拼长名 `qoder / Cantus 400K`、没有 provider 分组；**图二**「模型 & 思考深度」（对话内抽屉）按 provider 分组、行内是短名、当前项带勾选。用户诉求：「为了架构优化和公共能力复用，模型列表组件应该复用……包括引擎设置里也有模型选择，该处理的都处理好，应该以对话里模型列表组件为基准基础复用组件」。

判定为**功能设计遗漏 / 双处行为设计不一致的收口**（非纯代码 bug）：模型目录的展示口径从一开始就只按「单个入口」规划，同一份目录在两端被投影成多种形状 ——

- **短展示名**两份：桌面 `src/shared/engineModelCatalog.ts` 的 `modelDisplayLabel`（富 ctx）与手机 `SessionToolbar` 内另写的精简版；
- **provider 分组** 7 份：`ModelList.groupModelItems`、`SelectSheet.grouped`、`ModelVisibilitySheet.buildVisibilityGroups`、`SettingsView` 可见性 groups memo、`Composer.ompGroups`、`Composer.ocGroups`、`SessionToolbar.groupModels`；
- **隐藏黑名单「引擎 → 字段」派生** 8 处（`SettingsPage` / `remoteService` / `rpcHandler` / `settingsProjection` / `modelPickerFallback` / `modelCatalogs` / `SettingsSubagents` / `SettingsView` 三面）；
- **选中态** 5 套、**搜索阈值与匹配字段** 6 套；
- wire 上只有预拼长名（`RemoteEngineModelOption.label`），没有 provider 字段 —— 手机端只能靠切 label 反推 provider（`providerName ≠ providerID` 时切不掉），赛马/设置/定时任务因此永远出不了组头。

## 2. 架构与依赖方向

```
src/renderer/src (Composer / SettingsView / race / cron) ─┐
mobile/src (SessionToolbar / SettingsPage / race / cron) ─┼─→ src/shared-ui/components/ModelList.tsx
                                                          │            │
src/main/remote (rpcHandler / remoteService) ─────────────┴─→ src/shared/modelCatalog.ts ─→ @shared/{claudeModelLabels,types}
```

- 依赖方向严格 `renderer|mobile → shared-ui → shared`（契约 455；`check-reuse` R7-D 硬守卫）。
- `src/shared/modelCatalog.ts` **零 `engine === 'x'` 比较**（`check-engine-literals` 逐文件只减不增、新文件基线 0）：引擎差异一律由调用方**注入数据源**（`labels` / `claudeAliases` / `aliasGuard` / `staticLabels` / `stripPrefix`）或查表（`HIDDEN_MODEL_FIELDS`），引擎枚举在 `@shared/engineModelCatalog`（桌面与主进程共用；2026-11-05 从 race/ 迁出）。
- `ModelList` 是**纯表现件**：禁 `useT` / store / `document` / `window` / portal / `fixed inset-0`；文案（`emptyText`）与弹层容器（`Select` / `Sheet`）留在端内。

## 3. 单一真源清单（收口后各一份）

| # | 真源 | 落点 |
|---|---|---|
| 1 | 选择器条目类型 `ModelOption` | `@shared/modelCatalog`（`src/shared/engineModelCatalog.ts` 一行 `export type`） |
| 2 | 短展示名解析 `modelDisplayLabel` | `@shared/modelCatalog`（`@shared/engineModelCatalog` 保留同名引擎感知适配器，签名不变） |
| 3 | provider 分组键 `modelProviderOf` | 同上（权威表优先、缺表回落 slug 首个 `/`、**不改大小写**） |
| 4 | provider 友好名 `modelProviderLabel` | 同上（静态品牌表 → 注入表 → 原值；`TRAEWORK` 不会盖掉 `Trae`） |
| 5 | 分组归并 / 渲染序 `groupModelOptions` / `flattenModelGroups` | 同上（首次出现序；键盘下标与渲染序同源） |
| 6 | 搜索匹配 / 阈值 `filterModelOptions` / `shouldShowModelSearch` | 同上（阈值按**查询前**基数，`> 8`） |
| 7 | 当前值兜底 `withCurrent` | 同上（首项是哨兵 → 插其后；否则插首位；已在列表返回同一引用） |
| 8 | 隐藏黑名单字段表与过滤 `HIDDEN_MODEL_FIELDS` / `hiddenModelSlugs` / `filterHiddenSlugs` / `applyHiddenModels` | 同上（当前值即使被隐藏也保留） |
| 9 | 列表渲染 `ModelList` | `src/shared-ui/components/ModelList.tsx`（`single` = 契约 102 / `multi` = 契约 149） |
| 10 | claude 别名正名 / 子代理合法槽位 | `@shared/claudeModelLabels`、`@shared/subagentCapabilities`（既有，不新建） |

## 4. wire 只做加法（旧 PWA bundle 逐字节不变）

- `RemoteEngineModelOption` 增加 `provider?` / `providerLabel?`（`src/shared/remote.ts` + `mobile/src/rpc/protocol.ts` 同步，R3 parity 114 条通过）；`label` 语义**保持不变**（仍是预拼长名），短名由 `modelOptionsFromWire` 在消费侧用 `stripProviderPrefix` 派生。
- `SessionRuntimeView.models` 增加 `providerNames?`（**按 provider 键**，值域 = 可见 provider 集合；opencode 的 `providerName ≠ providerID` 时组头文案的唯一来源）。主进程 `setModelProviderNames` + `visibleProviderNames` 水合；`collectProviderNames` 由 opencode 目录建表。
- 主进程隐藏过滤改用共享表：`hiddenModelSlugs` / `filterHiddenSlugs`（基准取 `meta.modelId`，契约 141）。

## 5. 逐入口接线矩阵

**桌面端（10 面）**

| 入口 | 文件 |
|---|---|
| 对话内模型列表 + 子代理展开候选 | `src/renderer/src/components/Composer.tsx`（删 `ompGroups`/`ocGroups`/内联 `modelRow`；返回/搜索走 `t('back')` / `t('ocSearchModel')`） |
| 引擎默认模型、赛马 preJudge、赛马角色默认 | `SettingsView.tsx`（`Select items` + `withCurrent`，保留 `dshPending` 禁用与首项文案） |
| 子代理三处下拉 | `SettingsSubagents.tsx` |
| 定时任务两处下拉 | `ScheduledView.tsx` |
| 赛马发起 / 调整角色 | `race/RaceSetup.tsx`、`race/RoleTuneDialog.tsx`（保留「目录为空才出引擎默认」） |
| 视觉白名单（多选） | ~~`SettingsVision.tsx`~~（**已于 2026-11-03 随视觉子系统移除**） |
| 模型展示管理 | `SettingsView.tsx`（只共享分组与过滤，行渲染不动） |

**移动端（10 面）**

| 入口 | 文件 |
|---|---|
| 对话内「模型 & 思考深度」（基准） | `SessionToolbar.tsx`（删本地 `modelDisplayLabel`/`groupModels` + 死代码 `ModelPicker`/`ModelSheet`，净 −194 行） |
| 引擎默认 / 子代理角色 / Kimi 统一子代理 | `SettingsPage.tsx`（`modelOptionsFromWire` + `withCurrent` + `hiddenModelSlugs`） |
| **赛马默认角色（图一）** | `RaceSettingsPanel.tsx`（`modelOptionsFromWire`：组头 + 短名 + 勾选 + 哨兵首位） |
| 赛马发令 / 调整角色 | `RaceFireSheet.tsx`、`RaceTuneSheet.tsx` |
| 定时任务 | `CronSheet.tsx`（顺带修复 claude 网关映射名丢失） |
| 模型展示管理 | `ModelVisibilitySheet.tsx`（只共享分组与过滤） |
| 通用选择器容器 | `SelectSheet.tsx`（`SelectOption.groupLabel` 透传；**阈值 `>= 7` 一字未改**，契约 127） |

**桌面 `Select` items 模式**（`Select.tsx`）：弹层拆成「外层不滚动 + 吸顶搜索行 + 内层滚动区」（契约 102 要求搜索框不随列表滚走），宽度 `min(320, vw-16)`，圆角 `rounded-[18px] p-1.5`（契约 259）；键盘 `active` 用**分组后扁平序**（与 `ModelList` 的 `data-idx` 同源），搜索态由输入框接管焦点、`Esc` `stopPropagation` 后关弹层并把焦点还给触发钮；`children` 模式行为逐字不变。

## 6. 用户可见行为变化

- 所有模型列表按 provider 分组，组头为**友好名 + 计数**；行内是**短名**（不再重复 `provider / `）。
- 当前项统一为淡金底衬 + 右侧 Accent 勾（手机端此前只有文字变色）；组间分割线 `border-line/30`、行距 2px。
- 桌面设置/赛马/定时任务的模型下拉从扁平长名列表升级为 320px 分组可搜索浮层；行高 30.75 → 34.75px。
- 「跟随引擎默认 / 不覆盖」哨兵恒在首位；目录刷新后消失的当前值仍可见（排在哨兵之后）。
- 图一（赛马默认角色面板）与图二（对话内抽屉）现在同形。

## 7. 共享 vs 端内差异登记

准入规则：**只有某条契约明确要求两端不同时才允许 prop 分叉**。据此保留：选中态（102 single / 149 multi，组件内固定）、行尾 meta（桌面注入 ctx/image；手机本次不展示 ctx）、悬浮能力详情卡（桌面 `onHover`，触屏无 hover）、弹层容器与触发器（`Select` portal / `Sheet` 抽屉；107 与 102 本就不同）、搜索阈值（对话内 `> 8`，`SelectSheet` 通用面 `>= 7` 由契约 127 钉住）、引擎枚举（端内适配器）。

## 8. 门禁与验证

- 新增单测：`src/shared/modelCatalog.test.ts`（19 例，覆盖分组键/短名链/归并序/搜索阈值/当前值兜底/隐藏过滤/wire 派生）、`src/shared-ui/components/ModelList.test.tsx`（9 例，契约 102/149 + 键盘 ARIA + 空态 + hover）、手机包装器接线锚点 1 例。
- 同批改造既有测试：`Select.test.tsx`（items 模式 4 例：组头计数 / 当前值恰 1 / 8-9 阈值与搜索行在滚动区外 / `↓↓Enter` 提交高亮行 + Esc 不冒泡）、`Composer.modelPicker.test.tsx`（语义断言 + 子代理展开）、`SessionToolbar.labels.test.tsx`（+2）、`SettingsPage.raceDefaults.test.tsx`（+1，图一面）、`CronSheet.catalog.test.tsx`（+3）、`remoteService.runtimeLabels.test.ts`（+3，`providerNames` 投影）等。
- 终态实测：`tsc` web / node / mobile **三配置 0 错误**；定向 **344 例全绿**（桌面+共享+主进程 211、手机 133）；`check-reuse`（R1 128 符号 / R3 parity 114 条）、`--selftest`、`check-engine-literals`（**311 → 304 下降**）、`hooks-guard`、`ui-guard`、`airspace-guard`、`check-deps`、`lint`（170 / 基线 188，无新增）、`verify:artifacts`、`i18nParity` 全绿；按契约 417 **未跑全量**。
- `arch-budget` 棘轮：`Composer.tsx`（−32 分支 / −57 语句 / −6470 字节）与 `SettingsView.tsx`（低于基线）为净减；`rpcHandler.ts`（+3 分支 / +8 语句 / +1209 字节）与 `remoteService.ts`（+3 语句 / +744 字节）为本次净增（前者 HEAD 时已零余量、并发会话先加了 +934 字节）；其余违规属其他会话文件与 `src/shared/types.ts` 存量债。

## 9. 已知取舍与未收口

- 桌面 `SettingsView` 三处模型下拉为压回字节棘轮未传 `emptyText`（筛选无匹配时下拉内无「无匹配」提示，搜索与过滤本身正常）。
- `Select` 搜索态**空格不作为提交键**（否则无法检索 `GLM 5.3` 这类含空格模型名）；`children` 模式仍保留空格提交。
- 手机 `CronSheet` 非 claude 引擎的「目录外当前值」兜底行显示原始 id（旧实现会剥 `provider/` 前缀）；claude 网关映射名已修复并有 2 条用例钉住。
- `SettingsVision` 无专属单测（已随视觉子系统移除；`ModelList` multi 用例与双端 tsc 覆盖其余消费方）。
- 真机/像素未验证 → **待用户实测**（见 §10）。

## 10. 待用户实测（最小复现）

1. 桌面：对话内点模型胶囊 → 主模型行，应见 provider 组头 + 短名 + ctx chip，当前行恰 1 个勾；> 8 条出现吸顶搜索且列表滚动时搜索框不滚走；Esc 只关下拉不关设置页。
2. 桌面：设置 → 引擎默认模型（dsh 冷启动应禁用并显示「读取中」）/ 赛马默认 / 子代理 / 定时任务 / 视觉白名单（左侧 checkbox、无淡金底）。
3. 手机：设置 → 赛马 → 默认角色（**图一那面**）应与对话内抽屉同形。
4. 手机：赛马发令 / 调整角色、定时任务、引擎默认（kimi 无 `/` 别名也应有组头）。
5. 双端同一 omp / opencode 会话：同一模型显示同名、同组、同组头文案；把某模型隐藏后回选择器，当前值仍在（可改回）。

## 11. 2026-10-28 追加：kimi 统一子代理模型入口补齐（功能设计遗漏收口）

**现象**：手机端 设置 → 引擎 → kimi code →「子代理模型」抽屉是平铺长名（`kimi/k3.1-pro`、`wb/deepseek-flash`、`GLM 5.3`、`Kimi K3.1 Pro`），没有 provider 组头，与对话内「模型 & 思考深度」、引擎默认模型列表分叉。用户原话：「kimi code 子代理设置模型，没应用统一组件吗？再排查」。

**判据**：属**功能设计遗漏 / 双处行为不一致收口**（非纯代码 bug）—— 本轮统一复用时，「kimi 统一子代理」这条入口只换了渲染件（`MobileSelect listStyle="model"`），没有接共享**派生**（`modelOptionsFromWire`）。组件统一而数据口径仍旧，正是「同一交互多条入口只规划了其中一条」。

**改法**

| 端 | 文件 | 改动 |
|---|---|---|
| 手机 | `mobile/src/pages/SettingsPage.tsx`（`KimiSubagentSection`） | 候选改走 `modelOptionsFromWire`；哨兵 `inherit` 恒首位；当前已存别名不在目录里时由 `withCurrent` 补在哨兵之后（删掉手写幽灵行） |
| 桌面 | `src/renderer/src/components/SettingsSubagents.tsx`（`KimiSubagentCard`） | 不再用 store 的 `kimiModels` 别名表（不带 provider）；新增可选 `snap` prop，走 `enumerateEngineModelOptions('kimi', …)`（与赛马 / 引擎默认同一份）；快照未就绪回落别名表 |
| 桌面 | `src/renderer/src/components/SettingsView.tsx`（`SUBAGENT_CARD` / `EnginePane`） | 卡表签名加 `ctx.snap`，把本页已读取的引擎配置快照传给 unified 卡（不新增 hook、不新增逐引擎分支） |

**全量复核**：手机 10 面与桌面 10 面模型选择入口均在共享派生上（`modelOptionsFromWire` / `enumerateEngineModelOptions`），无第二份分组或短名实现。`Composer.tsx` 内 kimi 统一子代理那段 `DropdownItem` 平铺因 kimi 能力表 `scope: 'global'` 而不可达（`subagentCapability('kimi').scope === 'global'`），属死分支，只报告未改。

**测试与验证**

- 手机 `mobile/src/pages/SettingsPage.engineDefaults.test.tsx` 新增「kimi 统一子代理模型按 wire provider 分组」用例：断言组头 `Kimi` / `wb` 出现、别名仍可选、当前值恰 1 行勾选、哨兵 `inherit` 首位；按契约 203 反向破坏（还原旧 options）后该用例转红，复原即绿。
- 桌面沿用既有 `SettingsSubagents.test.tsx` / `SettingsSubagents.scope.test.tsx`（`KimiSubagentCard` 不传 `snap` 时回落别名表，行为不变）。
- 终态：`tsc` web / node / mobile 三配置 0 错误；定向 **35 + 62 例全绿**；`check-reuse`（parity 114 条）、`check-engine-literals`（304 不变）、`npm run lint`（167 / 基线 188）通过；按契约 417 **未跑全量**。

**待用户实测**：更新手机 PWA → 设置 → 引擎 → kimi code → 子代理模型，抽屉应出现 `Kimi` / `wb` 组头（右侧带计数）；点任意别名可保存，「跟随引擎默认」可回退。

## 12. 2026-11-05 追加：引擎模型枚举出 race/ 收口到 `@shared/engineModelCatalog`（设置页/对话/手机同源 + Claude 网关实际模型名）

**现象**：用户反馈「Claude Code 引擎设置里的模型列表，如果对接的是本地转接的，不要只显示 sonnet，应该显示具体的模型名。这个之前都是好的，现在怎么坏了。对话框里模型列表是对的，各个引擎，尤其 claude code 的模型列表最好做成复用的」。

**判据**：属**功能设计遗漏 / 多入口行为不一致收口**（非纯代码 bug）—— 引擎模型枚举虽然被 Composer / MessageItem / ScheduledView / SettingsView / SettingsSubagents / SettingsRace 共用，却住在 `src/renderer/src/components/race/modelCatalogs.ts`（赛马域）；主进程 `rpcHandler` 又为手机端目录另写了一份 claude 选项枚举，两处分叉。设置页 `EnginePane` 的 force 刷新会超越子组件的非 force 请求，旧 hook 只认「自己那次没被超越」→ 设置页拿不到快照，模型列表退化成静态别名（只显示「Claude Sonnet」）。

**改法**

| 端 | 文件 | 改动 |
|---|---|---|
| 共享 | `src/shared/engineModelCatalog.ts`（新增） | 引擎 → 模型选项 / 思考档 / 默认模型 / 展示名的唯一纯函数真源：`enumerateEngineModelOptions` / `engineModelEfforts` / `engineModelDefault` / `claudeModelOptions` / `engineDefaultEfforts` / `modelDisplayLabel`；`claudeModelOptions.value` 恒为别名槽位，`label` 走 `claudeModelLabel`（网关映射 → `wb/g:deepseek-flash（Sonnet）`，未映射 → 内置友好名） |
| 桌面 | `src/renderer/src/hooks/useEngineCatalogs.ts`（新增） | store 接线（快照单槽 + 各目录懒加载）；`useEngineModelLabel` 供赛马展示位使用 |
| 桌面 | `src/renderer/src/store/engineConfigsSnapshot.ts`（新增）/ `engineConfigsRefresh.ts` | 胜出快照写单槽；`useSyncExternalStore` 订阅，`apply` 成功后才发布 |
| 桌面 | `src/renderer/src/components/SettingsView.tsx` | `EnginePane` / `EnginesOverviewPane` 订阅单槽；本地快照仅冷启动兜底 |
| 主进程 | `src/main/remote/rpcHandler.ts` | 手机端 `engine.settingsCatalog` claude 目录改调 `claudeModelOptions`；`defaultEfforts` 改调 `engineDefaultEfforts`，删除 `defaultEffortsFor` |
| 清理 | `src/renderer/src/components/race/modelCatalogs.ts`（删除） | 测试迁至 `src/renderer/src/hooks/useEngineCatalogs.hiddenModels.test.tsx`；`race/` 只保留赛马组件 |

**行为**：设置页 / 对话内 / 手机端同一引擎同一模型显示同一名字；Claude 未配置网关时回落内置别名（`Claude Sonnet` 等），配置 `ANTHROPIC_DEFAULT_*_MODEL(_NAME)` 时显示实际模型名并附别名（如 `wb/g:deepseek-flash（Sonnet）`）；`value` 始终是别名槽位，CLI `--model` 路由不受影响；omp/opencode 的 provider 分组、隐藏黑名单、pi 档位、kimi 分组保持原样。

**验证**：真实 `~/.claude/settings.json` 探针（`readClaudeSnapshotAsync` → `claudeModelOptions`）输出 `sonnet → wb/g:deepseek-flash（Sonnet）` 等 5 个别名槽位；定向 `npx vitest run src/main/remote src/main/engine/claude` **103 文件 / 1099 例全绿**，设置页 + 共享目录 + 快照/竞态相关 **11 文件 / 99 例全绿**；`tsc` web / node / tests / mobile 四配置 0 错误；`npm run typecheck:web` 全静态门禁链通过；按契约 417 **未跑全量**。

**待用户实测**：设置 → 引擎 → Claude Code →「新会话默认 → 模型」应显示 `wb/g:deepseek-flash（Sonnet）` 等实际模型名，不再只显示「Claude Sonnet」；对话内模型列表保持原样；手机端设置 → 引擎 → Claude Code → 默认模型同文案。
