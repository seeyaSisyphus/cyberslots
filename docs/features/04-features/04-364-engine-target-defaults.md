# 4.364 引擎默认模型 / 思考深度全端统一加载（`@shared/engineTargetDefaults` 单一真源 · 双端解析门面 · 定时任务快照物化）

> 2026-11-30 落地。用户先问「跨引擎子代理，模型和深度那里不要显示跟随引擎设置吧？我不是已经引擎设置里配置了默认值吗？加载那个」，随后扩展为「所有设置到选择引擎模型与思考深度之处，都要应用。比如自动任务等」，再追问「架构慎重考虑过吗？有唯一真源吗？复用的吗？高内聚低耦合吗」，最后连续两轮派 Kimi XAgent + 本端子代理只读复审后裁定「快照物化。都处理好」。
>
> **判据：功能设计遗漏补齐 + 跨入口口径收口（非纯代码 bug）** —— 「引擎设置里的默认模型/思考深度」当初只规划了两个消费面：新建会话时由主进程注入（`sessionLifecycleOpsCoordinator`）、引擎设置页自己回显。**后置配置面（XAgent、定时任务、赛马设置/发令/调参）全部漏规划**：它们只列目录里的模型与档位，另加一个「跟随引擎默认 / 跟随默认 / 默认（最大档）」哨兵项 —— 用户配好的默认值既看不见也不会被选中，必须多点一次哨兵才「看起来像跟随」。更严重的是每个面板各写一份 `engineDefaults ?? 目录默认 ?? 末档` 的胶水：桌面 5 处、移动 3 处，判据逐渐漂移（有的兜底 `models[0]`、有的用 `modelOptions.length > 0` 当「目录就绪」、移动端只判 `Boolean(seg)`），写回语义也各走一套（该清空的地方存了硬值、该存快照的地方指望运行期再读设置）。属**同一交互的多条入口只规划了其中一条**的典型设计遗漏。

- **关联文档**：[04-04-composer.md](04-04-composer.md)（输入框与 XAgent 触发胶囊）、[04-09-cron.md](04-09-cron.md)（定时任务表单与运行期）、[04-95-mobile-cron.md](04-95-mobile-cron.md)（手机端定时任务）、[04-20-model-racing.md](04-20-model-racing.md)（赛马设置/发令/调参）、[04-353-cross-engine-subagent-mcp.md](04-353-cross-engine-subagent-mcp.md)（XAgent 双端配置面板）、[04-10-settings.md](04-10-settings.md)（引擎默认配置本体）、[04-337-model-list-unified-reuse.md](04-337-model-list-unified-reuse.md)（模型列表单一真源）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目 · 契约 734。

---

## 一、共享纯内核：一份解析 + 一份匹配 + 两种空值风格

新增 `src/shared/engineTargetDefaults.ts`（零 React / DOM / 引擎字面量），成为「选哪个引擎的模型、用哪一档思考深度、DSH 用哪个模式」的唯一解析真源：

- **`resolveEngineTargetDefaults(input)`** —— 优先级固定为 **显式覆盖 → `settings.engineDefaults[engine]` → 目录默认（`defaultModelId` / 模型级 `defaultEffort` / 引擎级 `defaultEffort`）→ 可选末档**，返回 `{ defaultModelId, effectiveModelId, efforts, defaultEffort, effectiveEffort, defaultAgentPreset, effectiveAgentPreset }`。「默认值」与「有效值」分开出：**面板显示的是有效值**（用户看到的就是会被执行的那一档），**写回判定用默认值**（选回默认即清覆盖）。
- **`clampEffortToSupported(requested, supported)`** —— 按 `off/none/minimal/low/medium/high/xhigh/max/ultra` 等级序双向钳位（`xhigh` 落到窄模型的 `high`、`minimal` 不落到 `off`、`'off'` 恒可直达），原先散在 `xagentResolve.ts` 与本内核两份实现已收成一份。
- **`matchCatalogModelEntry(requested, models)`** —— 目录条目匹配单一真源：`id` 精确 → `alias` / `label` → `/` 或 `:` 后缀，全程大小写不敏感。XAgent 运行期原先自己写了一份同样的匹配，已删。
- **`normalizeLinkedOverride(current, patch, emptyStyle)`** —— 联动覆盖写回归一，**显式区分两种空值协议**：`'undefined'`（XAgent / Dispatch：空 = 省略，交给下一个消费方）与 `'empty-string'`（赛马设置：`mergeRaceSettingsPatch` 只认 `''` 为清除）。切换 `modelId` 时自动把关联 `effort` 清成同一风格的空值。
- **`materializeTargetOverride(resolved)`** —— 把有效值物化成可持久化/可下发的实体快照（空字段转 `undefined`），定时任务与赛马发令/调参专用。

`src/shared/engineModelCatalog.ts` 同批补齐目录能力面（仍按 `engineManifest().modelCatalogSource` 表驱动、零引擎字面量）：`engineModelDefaultEffort(engine, modelId, src)`（各引擎各自的「配置默认 → 模型级默认 → 引擎侧兜底」链，`dsh-catalog` 还读 `defaultSelection`）、`engineModelCatalogKnown`（目录段是否真就绪）、`engineModelKnown`（**该模型**是否在目录内）、`engineHasStaticModelCatalog`（`claude` 这类内置别名目录）。`engineModelDefault` 的 `dsh-catalog` 分支改为优先 `defaultSelection`。

## 二、主进程：目录投影同源 + XAgent 运行期不再回灌

- **`src/main/engine/engineCatalogFacade.ts`**：`engine.settingsCatalog` 段新增 `defaultModelId` / `defaultEffort`，并给每个模型项补 `defaultEffort` —— 双端解析器因此不必各自再算一遍目录默认。
- **`src/main/xagent/sessionPortImpl.ts`**：`createXAgentCatalogPort` 走 `resolveEngineTargetDefaults` + `matchCatalogModelEntry` 生成每个引擎的 `defaultModelId` / `defaultEffort`，模型项透传 `defaultEffort` 与 `efforts`；`fallbackToMaxEffort: false`（运行期**不得**替用户把末档当默认）。
- **`src/shared/xagentResolve.ts`**：`resolveXAgentTarget` 收口到同一内核（`fallbackToMaxEffort: false` + `'fallback-when-supported'` 策略），删掉手写 clamp、本地 `matchCatalogEntry` 与过渡别名 `resolveXAgentTargetDefaults`。运行期判据按**模型级**生效：命中的模型若 `efforts: []`，既不下发 `engineDefaults.effort` 也不回落同引擎另一模型的 `defaultEffort`，并清掉非法 `requestedEffort`。
- **`src/shared/ipc.ts`**：`SessionCreateRequest.effort` 扩成 `string | null` —— `null` = 调用方已解析出「该模型无思考档」，`sessions.create` 因此不再用 `engineDefaults.effort` 二次回灌（XAgent 派生子会话与已物化快照的无头 Cron 走这条）。

## 三、桌面端：目录门面稳定 + 纯解析器工厂 + 五处胶水清零

- **`src/renderer/src/hooks/useEngineCatalogs.ts`**：`source` 与全部读取方法改用 `useMemo` / `useCallback` 稳定引用（此前每次渲染重建，正是 `useEngineRoleSelection` 依赖抖动与 `ScheduledView` 两处 `eslint-disable-next-line react-hooks/exhaustive-deps` 的根因），并新增 `catalogKnown(engine)` / `modelKnown(engine, modelId)` 两个能力面。
- **`src/renderer/src/hooks/useEngineTargetResolver.ts`**：新增纯工厂 `createDesktopTargetResolver(catalogs, engineDefaults)` + 薄 hook `useEngineTargetResolver(active)`，一次给出 `{ catalogs, engineDefaults, resolveTarget }`，内部完成「目录就绪判定 + 默认模型 + 档位 + 模型级 `defaultEffort` + DSH preset」。对 `defaultEffort` / `catalogKnown` / `modelKnown` **全部可选链兼容**（`RoleTuneDialog.test.tsx` 这类局部目录 mock 不会因缺方法而炸）。
- **五处消费方统一改吃 `resolveTarget`**：
  - `composer/XAgentPopover.tsx`：摘要行直接拼「模型 · 思考深度 · 模式」，展开区模型行 / 档位按钮 / 模式下拉直接回显有效值；`aria-pressed` 跟有效档位走；点回默认值即清覆盖。取 `fallbackToMaxEffort: false` + `'clear-when-no-efforts'`，与后端 `resolveXAgentTarget` 完全同口径。
  - `ScheduledView.tsx`：删掉 `antigravityModels` 订阅、内联解析块与两处 `eslint-disable`；解析结果同时喂 `useCronEditorController.resolveEngineDefaults`（切引擎/切模型/提交时物化快照）。
  - `useEngineRoleSelection.ts`：改用 `resolveTarget`，`applyConcreteRoleChange` / `reconcileConcreteDrafts` 走 `materializeTargetOverride`；设置面 `applyFollowDefaultRolePatch` 走 `normalizeLinkedOverride(..., 'empty-string')`。
  - `race/RaceRoleRows.tsx`：props 从 7 项瘦到 `modelOptions + resolveTarget`（删 `mode` / `effortOptions` / `defaultModel` / `defaultEffort` / `engineDefaults`），行内只调一次解析，**保持受控展示组件、不订阅 store**。
  - `SettingsRace.tsx` / `race/RaceSetup.tsx` / `race/RoleTuneDialog.tsx`：同步换签名；`SettingsRace` 的 `onRowChange` 复用 `resolveTarget` 判默认值归一，`RoleTuneDialog` 的 `onRowChange` 改为**整对象替换** `applyConcreteRoleChange` 的返回值（此前的浅合并 `patch()` 会把已 `delete` 的 `agentPreset` 又拼回去）。

## 四、移动端：wire 目录派生合一（`engineTargetModel.ts`）

- **`deriveEngineTargetModel({ engine, target, catalog, engineDefaults, locale, showAgentPreset, effortLabel, ... })`** 成为唯一 wire 门面：一次 `catalog[engine]` 查表 → `resolveEngineTargetDefaults` → `modelOptionsFromWire` / Claude 别名 label → 档位选项（含已存但不在目录内的「幽灵档」Δ）→ 返回 `{ resolved, models, efforts, effortDisabled, supportsPreset, modelShortText, catalogKnown, modelKnown }`。上一轮遗留的死参数 `allowEmptyDefault` / `followModelLabel` / `followEffortLabel` 与独立 `modelId` / `effort` 入参一并删除。
- **`catalogKnown` 与桌面同口径**：除内置静态别名目录（`claude`）外必须拿到**非空模型列表**才算就绪 —— 修掉 DSH 降级段（`models: []` 但 `presets` 存活）与「模型目录拉取失败」被当成「真的没有模型」的误判。
- **`xagentOverrideModelLabel(target, catalog, locale)`**：只渲染用户**显式覆盖**的模型名，未覆盖返回空串 —— 会话底栏胶囊的语义是「我改了什么」，绝不把引擎默认冒充成用户覆盖（`SessionPage` 已切到该函数）。
- 消费方迁移：`XAgentConfigSheet.tsx`（模型/思考深度/模式三个 `SelectSheet` 直接回显有效值、无哨兵项；打开态外部 `focusEngine` 变更同步切换激活引擎）、`CronSheet.tsx`（解析结果同时喂控制器与提交、保留契约 173 的 `segPending` 加载态与「该模型不支持自定义思考深度」区分）、`race/raceRoleModel.ts`（`deriveRaceRoleFieldState` / `buildRoleEngineSwitchPatch` / `buildRoleModelSwitchPatch` / `materializeRoleCatalogDefaults` 全部改吃 `deriveEngineTargetModel`，并修正切引擎误取 `efforts[0]` 最低档的旧缺陷）、`race/RaceRoleConfigList.tsx`、`RaceSettingsPanel.tsx`、`RaceFireSheet.tsx`、`RaceTuneSheet.tsx`。`materializeRoleCatalogDefaults` 不再因 `catalog` 为空整体早退 —— 目录未到时也先按 `settings.engineDefaults` 物化。

## 五、写回语义三分（本次最关键的一条纪律）

「移除跟随默认哨兵」只等于**移除 UI 占位项**，绝不等于统一写同一种空值。三个场景三种语义，各有唯一出口：

| 场景 | 输出 | 出口 |
|---|---|---|
| XAgent / `XAgentDispatchTarget` | `undefined`（省略即继承） | `normalizeLinkedOverride(..., 'undefined')` |
| 赛马**设置面**角色默认 | `''`（`mergeRaceSettingsPatch` 的清除语义） | `normalizeLinkedOverride(..., 'empty-string')` |
| 定时任务、赛马**发令/调参** | 具体快照 `{ modelId, effort?, agentPreset? }` | `materializeTargetOverride(resolveTarget(...))` |

定时任务因此变成**真快照**：无头任务、绑定「统一切换到」在切引擎、切模型、切模式往返与提交时都物化当时的解析结果（`useCronEditorController.snapshotFor`），**改引擎设置不再影响已保存的任务**；绑定「跟随各对话」仍写 `undefined`，继续继承各会话自身配置。跨模式往返另加两道闸：切到 `headless`/`follow` 时清掉旧 `switchEngine`，切回 `switch` 时按当前 `switchEngine` 重新物化 —— 根除「引擎 A + 引擎 B 模型」的污染快照。

## 六、运行期与会话侧对齐（快照必须真的被执行）

- **忙碌排队保留快照**：`QueuedMessage` / `OutboxEnqueueInput` 增 `modelId` / `effort` 并随 Outbox 原子持久化；`SessionQueueCoordinator` 在出队派发与空闲 `steerQueued` 回退两处都透传 `item.effort`，不再写死 `undefined`（此前空闲直发用快照档位、排队出队却用会话残留档位，同一任务两种行为）。
- **同引擎换模延到出队**：会话 busy 时不再中途 `setModel`（那会篡改正在执行或排在前面的用户消息所用模型），改为把目标 `modelId` 一并入队，出队前切换；`setModel` 失败则 fail-closed —— 该项结算 `'error'`、不派发 prompt、立即推进后续队列项。
- **DSH 未记录模式兼容**：`cronRunSupport` 改用 `engineSupportsAgentPreset(target)` 判定，并把未记录的 `meta.agentPreset` 视为与默认 `standard` 兼容（非默认模式仍严格拒绝）；修掉本次「快照恒物化 `standard`」与存量 `undefined` 会话相撞导致任务误报失败。
- **会话创建与切引擎不二次覆盖**：`chatStore.createSession` 只在 `!req.effort` 时才补 `engineDefaults.effort`；`chatStoreSessionActions.forkToEngine` 直接以主进程返回的 `meta.effort` 同步 `efforts` 槽位，不再事后 `setSessionEffort` 回写或误清。
- **连续切模型回滚修正**：`chatStoreRuntime` 按会话跟踪 `setModel` 请求代次与「本批并发爆发前的最后权威模型」，`O → A → B` 且 B 失败时回滚到 `O` 而不是未生效的 `A`；权威 `sessionMetasChanged` 在无本地在途请求时同步校准 `ui[id].models.current`。

## 七、守卫、测试与验证

- **复用守卫**：`scripts/check-reuse.mjs` 的 `REPEAT_DENYLIST` 新增 `engineModelDefaultEffort` / `engineModelCatalogKnown` / `clampEffortToSupported` / `matchCatalogModelEntry` / `resolveEngineTargetDefaults` / `normalizeLinkedOverride` / `materializeTargetOverride` 七个符号 —— 任何人再在 `src/shared` 之外另写一份同名实现即被拦。
- **新增用例**：`src/shared/engineTargetDefaults.test.ts`（优先级 / 三种 `unknownEffortPolicy` / `fallbackToMaxEffort:false` / 模型能力未知时保留显式 effort / 匹配核 / 两种空值归一 / 快照物化）、`src/renderer/src/hooks/useEngineTargetResolver.test.tsx`（部分 mock 兼容 + 引用稳定性）、`src/main/xagent/sessionPortImpl.test.ts`（目录端口逐模型 `defaultEffort` / 窄模型钳位 / 目录外配置保留）、`mobile/src/components/race/raceRoleModel.test.ts`（空目录也物化 `engineDefaults`）。
- **更新用例**：`engineModelCatalog.test.ts`、`xagentResolve.test.ts`、`useCronEditorController.test.tsx`（快照物化 / 跨模式往返 / 策略对齐）、`CronService.multi.test.ts` 与 `CronService.singleBusy.test.ts`（同引擎忙碌换模延后 + 失败 fail-closed + 排队 effort 保真）、`CronService.dshPreset.test.ts`（未记录模式兼容）、`OutboxStore.test.ts` 与 `sessionQueueCoordinator.auditFixes.test.ts`（`effort` / `modelId` 随队列持久化与出队）、`chatStore.engineSwitch.test.ts` 与 `chatStore.transientToast.test.ts`（显式 effort 不被覆盖 / 连续切模型回滚）、`XAgentUi.test.tsx`、`XAgentMobileUi.test.tsx`、`CronSheet.catalog.test.tsx`、`ScheduledView.piCatalog.test.tsx`、`RaceRoleRows.test.tsx`、`RoleTuneDialog.test.tsx`、`SettingsPage.raceDefaults.test.tsx`、`RaceFireSheet.dsh.test.tsx`。
- **验证（末笔改动后）**：定向 `npx vitest run` **37 个测试文件 / 446 例全绿**；`npm run typecheck` 四段（node / web 含全链静态门禁 / mobile / tests）exit 0；`node scripts/check-reuse.mjs --selftest` 通过；改动文件 `npx oxlint` 0 error（仅 `ScheduledView.tsx` 3 条非本次引入的存量未使用变量 warning）。按契约 417 **未跑全量**。`scope:check` 越界清单全部为同工作树他会话在途改动，本任务文件均在声明面内。
- **待用户实测**：① 「设置 → 引擎」给某引擎配默认模型 + 思考深度 → 桌面/手机 XAgent 面板、定时任务（无头与绑定切引擎）、赛马（设置/发令/调参）都直接回显该值，且任何下拉都不再出现「跟随引擎默认 / 跟随默认 / 默认（最大档）」；② 保存定时任务后改引擎设置 → 已存任务保持原快照不变；绑定「跟随各对话」保存后改设置 → 下次运行仍按各会话自身配置；③ 目标会话正在跑回合时触发带自定义思考深度的定时任务 → 当前回合不被中途换模，出队执行时才切模型并按任务档位运行。

**行为口诀**：**「默认值只许从 `engineTargetDefaults` 解析，面板直接显示会被执行的那一档 —— 别让用户在哨兵项里猜；空值有三种方言：省略、空串、快照，选错一种就是把『跟随』变硬编码；定时任务存快照，改设置不改历史」**。

> [← 返回总览](../index.md)
