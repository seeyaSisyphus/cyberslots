# 4.402 全引擎模型展示管理共享化与 Kimi Code / DSH / Codex / Antigravity 双端接入（manifest 单一真源 · 共享 delta 读写 · 桌面统一入口 · Kimi KAP 合并）

> 2026-12-22 落地：用户要求「Kimi Code、DSH、Codex、Antigravity 也希望能支持配置显示隐藏的模型，双端都要。是否把这块能力提取出来复用，做到架构最优解？高内聚低耦合」。判据为**功能设计遗漏补齐 + 架构收口**：模型展示管理此前只覆盖 opencode / omp / pi，且桌面端各引擎卡片各自挂载 `OpencodeModelVisibility` / `OmpModelVisibility` / `PiModelVisibility`，手机端仍按引擎手写 delta 映射。本次把引擎声明、字段读写、过滤/投影与双端管理入口统一收口，并把四个新引擎接入同一套能力。

- **关联文档**：[04-362-pi-model-visibility.md](04-362-pi-model-visibility.md)（Pi 历史接入记录，已收口至本文共享实现）、[04-10-settings.md](04-10-settings.md)（设置页引擎卡与统一管理入口）、[04-337-model-list-unified-reuse.md](04-337-model-list-unified-reuse.md)（模型列表单一真源）、[04-96-mobile-settings-categories-and-engine-defaults.md](04-96-mobile-settings-categories-and-engine-defaults.md)（手机端设置分类与抽屉）、[04-396-session-mcp-gateway-opencode-dsh.md](04-396-session-mcp-gateway-opencode-dsh.md)（Kimi KAP 运行时目录与引擎宿主）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。

---

## 一、共享层：manifest 声明 + 规格表驱动

- **引擎声明唯一真源**：`src/shared/engines/*.manifest.ts` 的 `modelVisibilitySpec` 声明 `{ field, deltaField, legacyDeltaField? }`；新增 Kimi Code（`kimiHiddenModels`）、DSH（`dshHiddenModels`）、Codex（`codexHiddenModels`）、Antigravity（`antigravityHiddenModels`），opencode / omp / pi 同表；omp 退役 delta 键 `ompRpcHiddenModelsDelta` 通过 `legacyDeltaField` 声明，读写两侧不再手写引擎特判。`HiddenModelField` / `HiddenModelsDeltaField`（模板字面量 `${HiddenModelField}Delta`）与 `MODEL_VISIBILITY_SPEC_LIST` 由 manifest 派生。
- **设置与投影表驱动**：`src/shared/domain/settings.ts` 增四个黑名单字段；`src/main/config/settings.ts` 的默认值（`hiddenModelDefaults`）与 `migrate()` 消毒（`sanitizeHiddenModels`）遍历 `MODEL_VISIBILITY_SPEC_LIST`；`toPublicSettings` 恒下发全部黑名单数组（缺键才表示旧宿主，手机端只读态依赖三态）；`mobile/src/rpc/protocol.ts` 的 `PublicSettings extends HiddenModelsCarrier`，不再重复声明字段。
- **增量写单一收口**：`src/shared/remote.ts` 的 `HiddenModelsCarrier` / `HiddenModelsDeltaPatch` / `resolveHiddenModelsDeltaPatch` / `hiddenModelsChanged` 全部遍历规格表；`hiddenModelsDeltaWrite(field, delta)` 供双端构造增量写。`SettingsWritePatch` 输入类型排除整表黑名单字段；resolver 从 patch 副本剥离整表字段、delta 命令键与 legacy 键，并对权威 `before` 做 `(当前 \ remove) ∪ add` 合并（删空如实落 `[]`，不收敛成 `undefined`）。桌面 IPC 与手机 `settings.update` 共用同一实现。
- **共享选择/过滤/当前值**：`@shared/modelCatalog` 的 `hiddenModelSlugs` / `filterHiddenSlugs` / `applyHiddenModels` / `buildEffectiveModelOptions` / `modelOptionsFromWire` 继续作为双端唯一实现；`engineModelKnown` 将命中黑名单的模型（Antigravity 先按 canonical 基名归一）判为未知，避免清掉已存档位；`engineModelDefault` 跳过隐藏项，隐藏配置默认后落到下一可见项。
- **Kimi KAP 运行时目录合并**：`EngineModelSource.kimiCatalog` 合并 config.toml 别名与 KAP `/api/v1/models`；config 别名展示语义优先，KAP 补充未声明模型及 provider / displayName / efforts / defaultEffort / contextWindow 元数据；`engineModelEfforts` / `engineModelDefaultEffort` 按字段回落 config 条目。`sessionRuntimeSelect` 过滤隐藏项时以 canonical `currentModelId` 保留当前模型（修复 Antigravity 旧后缀模型）。

## 二、主进程：选择面过滤、管理面完整与目录降级

- `src/main/engine/engineCatalogFacade.ts`：删除各引擎独立 `hiddenOc/hiddenOmp/hiddenPi` 分支与手写 `visibility.rows`；选择面统一按 `hiddenModelSlugs` 过滤，管理面统一由 `enumerateEngineVisibilityRows` 输出**未过滤**完整行（`slug` / `providerID` / `providerName` / `label` / `contextWindow`）。
- **错误态不伪装空目录**：Codex 段构建器在 `snap.codex.error` / `probeState === 'unknown'` / `catalogProbeState === 'unknown'` 时不生成段，Kimi 段构建器在 `snap.kimi.error` / `probeState === 'unknown'` 时不生成段；DSH 无目录且无 presets 时不生成段（有 presets 可保留 presets 与 `presetsDegraded`），Pi / Antigravity 无目录或报错且无模型时不生成段。段已生成但目录源报错（`dshCatalog.error` / `kimiCatalogError` / `piCatalog.error` / `agyCatalog.error`）时，该引擎标 `modelsDegraded: true` 并省略 `visibility`（选择面保留可用行），其它引擎管理面不受影响；Kimi KAP 仍受独立段预算 `KIMI_CATALOG_BUDGET_MS`（5s）约束，超时记 `kimiCatalogError` 使 Kimi 省略 `visibility` 并保留 `pending` 超时自愈链。
- **KAP 严格失败信号与三参不主动拉起**：`KapServerHost.fetchModelCatalog(force = false, throwOnError = false, allowStart = true)` 内层请求统一抛错（HTTP 非 2xx / 业务 code 非 0 / 代次失效），严格路径向上抛出供管理面进入重试态，非严格默认路径回退旧缓存或空表；`allowStart=false` 时不主动拉起 `kimi web`，改走 `serverInfoForRead` 复用已在运行的宿主。桌面 `kimiCatalogGet` IPC 调 `sessions.kimiCatalog(!!force, true, false)`（严格失败上抛、不主动 spawn，成功后持久化展示名 bootstrap），见 `src/main/ipc/engine.ipc.ts` / `src/preload/index.ts` / `src/shared/ipc.ts`。
- **Kimi 子代理 / XAgent 复用同一目录**：`rpcHandler.engineSettingsCatalog` 与 `createXAgentCatalogPort` 注入 `kimiCatalog` / `kimiCatalogSnapshot`（均传 `allowStart=false`），手机端与 XAgent 目录均可见 KAP-only 模型且不额外拉起宿主。

## 三、桌面渲染层：唯一 `EngineModelVisibility` 入口

- 新增 `src/renderer/src/components/SettingsModelVisibility.tsx`：`EngineModelVisibility` 由 `modelVisibilitySpec(engine)` 驱动，经 `useEngineCatalogs(false, [engine]).visibilityRows(engine)` 读取管理行，`hiddenModelsDeltaWrite(spec.deltaField, delta)` 写入；展示组件 `ModelVisibility`（provider 折叠、逐行眼睛、组级批量、搜索）也收进同一文件导出，不再从 `SettingsEngineCards.tsx` 复用。
- `src/renderer/src/components/SettingsView.tsx` 的 `EnginePane` 统一挂载 `<EngineModelVisibility key={engine} engine={engine} />`（切引擎按 key 重置本地态）；删除 `OpencodeModelVisibility` / `OmpModelVisibility` / `PiModelVisibility` 三份适配器与卡片内挂载，`SettingsView.tsx` 只 import `EngineModelVisibility`，不再 re-export `ModelVisibility`。
- **KAP 目录懒加载与优先级**：`src/renderer/src/store/chatStoreCatalogInit.ts` 的 `loadKimiCatalog` 经 `runCatalogSlot` 单飞去重，非 force 且已有非空缓存且无错误时复用，写入前后用 `kimiRuntimeCatalogRevision()` + `isKimiCatalogWriteCurrent` 拦截迟到回包；`src/renderer/src/store/kimiCatalogSync.ts` 的 `syncKimiRuntimeCatalog` 在内容真变化时更新全局 `s.kimiCatalog` 并递增 `runtimeCatalogRevision`（由 `desktopEventProjector.ts` 处理携带非空 catalog 的运行时事件调用）。`useEngineCatalogs` 的 `useKimiRuntimeCatalog` 优先级为全局 `s.kimiCatalog` → 当前活跃会话 `ui[activeSessionId].models.catalog` → 最近更新且非归档/非赛马/非 sidechat 的带目录会话；`SettingsPi` 的引擎刷新表补 `kimi-catalog`。
- **子代理 / 预热同步过滤**：`KimiSubagentCard` 与 Composer 的 Kimi 统一子代理候选改用 `enumerateRawEngineModelOptions` 合并 KAP，并传 `hiddenModelSlugs(settings, 'kimi')` 保留当前已选隐藏模型；桌面 `AntigravityWarmupSection` 候选项经 `applyHiddenModels` 过滤且当前配置保留；`SettingsAntigravity` 的隐藏列表使用稳定 `settings + useMemo` selector，避免派生数组导致无限重渲染。

## 四、手机端：复用抽屉与权威 delta 合并

- `mobile/src/pages/SettingsPage.tsx`：`applyPublicSettingsPatch` 直接复用 `resolveHiddenModelsDeltaPatch`（乐观投影剥离命令键并与服务端同口径合并），删除 `HIDDEN_MODELS_DELTA_PATCH` 逐引擎映射；写入判定遍历 `MODEL_VISIBILITY_SPEC_LIST`；黑名单写入成功后 `catalogRetry` 重拉目录，使「取消隐藏非当前模型」即时回到选择面。
- `ModelVisibilitySheet`：无 provider 引擎（Codex / Antigravity）用 `engineLabel` 作为组头与搜索回落；手机端选择面（引擎默认、子代理、Kimi 统一、Antigravity 预热）传本地 `hidden` / `hiddenSlugs`，当前模型仍由 `visibilityRows` 兜底保留。
- **目录失败态**：抽屉 `failed` 同时识别「段缺失」与「段存在但 `visibility` 缺失」，配置解析失败、DSH 错误、Kimi KAP 失败/超时均显示失败可重试，不谎报「没有可管理的模型」；真实空目录仍走空态且不给重试。

## 五、验证与待实测

- **定向测试**：27 个相关测试文件 **570 例通过**（共享模型目录/增量写/运行时投影、主进程设置/投影/RPC/目录门面/KAP host/XAgent、桌面统一入口/子代理/预热/Composer、手机抽屉/设置页/预热），另有 i18n parity + English purity **28 例通过**；按契约 417 **未跑全量**。
- **可失败性自检**：临时跳过 Codex 的 `hiddenModelsChanged` 判定，新增表驱动用例按预期转红，恢复后回绿。
- **真实 Electron 隔离验收**：桌面设置页真实渲染确认 Kimi「Model visibility 14/14」与 Codex「11/11」；DSH / Antigravity 在该离线 profile 无可用目录。隔离 harness 白名单拒绝 `kimiHiddenModelsDelta` 写入，隐藏/恢复落盘与双端同步**待用户实测**：设置 → 引擎 → 对应引擎 → 模型展示，隐藏并恢复一个非当前模型，确认计数、选择列表与手机端同步。
- **实现口诀**：**「引擎只声明 manifest，读写都遍历规格表；选择面过滤、管理面保留全量；写入只发增量并剥离命令键；目录不可得不伪装空目录；当前模型永远保留，不写引擎配置文件」**。

## 六、2026-12-23 多轮审核收口（目录容错、Provider 合并与缓存代次）

在基础接入提交 `73a27d30` 之后，本对话以「派多路只读子代理审核 → 核实并修复确认问题 → 再审」loop 推进至第 19 轮五路终审全部无确认问题。相关代码已分三笔纯净提交落库：`ed4375f8`（主收口，109 文件）、`d3050806`（补内置 Codex Provider 鉴权判定归属 `src/shared/engines/codex.manifest.ts`）、`0da08a48`（提交树中剥离 `worktreeBranchOut.ts` 误混入的多目录改动，仅保留 4 处 `codexProviderId` 窗口参数修正）。

### 6.1 隐藏语义、默认模型与思考档位同源

- **canonical 黑名单与恢复**：选择面黑名单候选不再把同基名的 ghost 行折叠进候选；取消隐藏按 `canonicalModelAliases`（`src/shared/engineModelCatalog.ts`）同时移除原始别名，避免上游别名/基名归一残留。
- **Codex 浏览与手输双拦截**：`ModelPickerViews.tsx` 的手输直达项同时受浏览拦截与 `hiddenChoiceIds`（由 `Composer.tsx` 传入 `codexHiddenModels`）约束，已隐藏的 Codex 模型不能靠手输精确 ID 绕过黑名单。
- **默认模型与档位**：`codexVisibleDefaultModel`（`src/renderer/src/components/modelPickerFallback.ts`）同时供 Codex 选择器回退与 `chatStoreEffortCatalog` 使用，非 Codex 引擎不借用 Codex 默认模型；`resolvePickedModelEfforts`（`src/renderer/src/effort.ts`）按「配置档 → 条目 `defaultEffort` → `medium`」解析并校验结果落在该模型可选 `efforts` 值域内；Codex / pi / Antigravity 目录回退仍保留 current ghost 供当前会话回显。

### 6.2 Codex Provider 目录合并与就绪真值

- **单一合并入口**：`resolveCodexActiveProviderCatalog`（`src/shared/codexProvider.ts`）统一合并 profile / default / endpoint / global 四层目录；`hasCatalogModels` 区分真实模型与默认占位，`catalogReady:false` 的占位目录不算就绪；profile 目录不借用顶层 catalog 的 `default` 模型，`profileEffort` 优先于条目 `defaultEffort`。
- **内置 Provider 识别一致**：内置 profiles 生成 `isBuiltin` 条目，`codexActiveCustomProvider` / `buildCodexSessionProviderScope` / 桌面 Provider 设置卡共用同一识别口径；内置非 OpenAI Provider 即使没有自定义 profile，用户在设置中 pin 过后也能切回；非 active 的 OpenAI 条目只保留自己的 `profileModel` 不串默认。
- **鉴权判定归属**：内置 Codex Provider 的鉴权/就绪声明归位到 `src/shared/engines/codex.manifest.ts`（`d3050806`），不再由非属主模块代判。

### 6.3 KAP 生命周期与目录缓存同源代次

- **KAP 单飞与生命周期复核**（`src/main/engine/kimi/KapServerHost.ts`）：同一 `startGen` 启动尝试单飞采纳；`adoptCommittedAttempt` 单调 CAS 防旧采纳覆盖新宿主；`serverInfoForRead` 在 `starting` 状态 `await` 之后复核 lifecycle 代次，已销毁/换代宿主不再被读目录使用。
- **聚合目录缓存代次**（`src/main/engine/engineCatalogFacade.ts`）：Kimi 段优先用 `kimiCatalogSnapshot(force, false)` 并受 `kimiKapCatalogAvailable(snap.kimi?.kap)` 门控；缓存新旧以入口 `kimiRevisionAtStart` 与本次结果 `revision` 对比当前 `kimiCatalogRevision` 判定（无快照时**不**用构建完成时的 current revision 给旧快照兜底，见 `staleKimi` 删 `out.kimi` 逻辑）；全量缓存 `engineCatalogCache`、段缓存 `segmentCache` 与在途段条目均记录并校验 `configGeneration`，段加载序号 `segmentLoadSeqByKey` 单调递增且落地回调同时校验 `segGen` 与 `segSeq`。相关代次回归见 `engineCatalogFacade.test.ts` 的「does not cache a config-only Kimi result under a revision reached during the build」等用例。
- **远端水合与桌面迟到回包**：`src/main/remote/rpcSessionRoutes.ts` 的 `kimi-catalog` hydrator 优先取 `kimiCatalogSnapshot(false, false)` 的同源 `revision`（无快照接口时记录入口 `fallbackRevisionAtStart` 与落点 `safeKimiCatalogRevision` 比较，不一致判 stale），hydrator 内只组装纯数据、不提前写共享状态，统一在代次/切引擎守卫通过后落桶；桌面 `loadKimiCatalog` 以 `kimiRuntimeCatalogRevision()` 拦截迟到写入。

### 6.4 移动端共享 hook、降级横幅与未提交边界

- **复用 hook 与横幅**：`mobile/src/hooks/useEngineSettingsCatalog.ts` 的 `useEngineSettingsCatalogState(active)` 与 `mobile/src/components/EngineCatalogDegradedNotice.tsx` 在设置、`CronSheet`、`RaceFireSheet` / `RaceTuneSheet` / `RaceSettingsPanel` 与 `XAgentConfigSheet` 复用；`modelsDegraded` 或 `visibility` 缺失使 `ModelVisibilitySheet` 进入 `failed` 重试态而非空态，取消隐藏成功后重拉目录。
- **留在工作区未提交的本对话改动**：`src/main/devHarness/isolationPolicy.ts` 与 `isolationPolicy.test.ts` 整个文件属其他会话尚未跟踪入库的 Dev Harness 基座，本对话仅在其中追加 `IPC.codexProviderCatalog`、`IPC.codexProviderCatalogsGet` 两个只读 allowlist 及对应单测（验证目录只读放行、`codexHiddenModels` 写入仍拒绝）；为不替他人物主提交整个未跟踪基座，这两个文件保持工作区原状。各共用文件中属于其他会话的功能块（Harness 设置守卫、日志、只读预览横幅、`catalogResultFallback`、多目录预检等）也按边界纪律保留在工作区未暂存。

### 6.5 本轮验证证据与遗留外部项（未跑全量）

- **终审与提交快照测试**：第 19 轮五路审核无确认问题；将三笔提交终态 `0da08a48` 导出到 `/tmp` 独立目录跑 25 个核心测试文件，`vitest` 退出码 0、115 个 suite、**465/465 用例通过**。提交快照 `tsc` 在 `/tmp` 多次运行超 180–280s 超时，**未取得快照 `tsc` 终态通过证据**（修正前快照报出的 `worktreeBranchOut.ts` 参数问题已在 `0da08a48` 提交树内修正）。
- **整合工作树定向验证**：相关定向回归 **994/994 通过**（未跑全量）；lint、hooks-guard、ui-guard、airspace、reuse、deps、arch-hub、engine-literals 守卫通过。整合工作树双端 `tsc` 仅剩外部 `src/main/browser/screenshotTool.ts:1344`（`domSignatureComplete` 不在 `ScreenshotProvenanceRecord` 上）报错，另有外部 arch-budget 与 `engineIsolation.ts` 注册面漂移，均不属本对话面、未代改。
- **真实隔离 Electron 探针**：隔离 profile 下真实渲染确认 Codex `Showing 12 / 12` 与 Kimi 失败 `Retry` 入口，且全程未拉起 `kimi web` 子进程。
- **待用户实测（最小复现）**：
  1. 桌面「设置 → 引擎」分别进入 Kimi Code / DSH / Codex / Antigravity，隐藏并恢复一个非当前模型 → 眼睛状态与计数即时变化、模型选择器同步增减，重启应用后黑名单持久化；手机端同路径操作结果一致。
  2. 桌面隐藏某模型后看手机端、手机端取消隐藏后看桌面端 → 双端经 `settings.update` delta 合并收敛一致，取消隐藏的非当前模型立即回到选择列表。
  3. Codex 配置多个 Provider（含内置非 OpenAI Provider）→ 手输已隐藏模型被拦截不生成直达项；内置非 OpenAI Provider 在设置中 pin 后可切回；断开目录源或模拟 KAP 未启动 → 管理抽屉与各配置面板显示失败与 Retry，不出现「没有可管理的模型」假空态，也不后台拉起 `kimi web`。

### 6.6 契约与避坑沉淀

- **契约 872**（`docs/agents/remote.md`，强绑定登记于 `scripts/contract-verify.json["872"]`）：跨端模型隐藏增量写与目录降级/缓存代次契约 —— 规格表增量合并剥离命令键、选择面过滤管理面留全、ghost 不充当 canonical 候选且恢复清原始别名、失败省略 `visibility` 不装空目录、Provider 目录按真实非错模型判就绪、缓存与水合只按入口同源 revision/`configGeneration` 提交。
- **BP-ENG-054**（`docs/bug-patterns/index.md`）：目录缓存用完成时新 revision/代次给旧快照背书（次数 2：无 Kimi 快照时回退构建末 current revision、配置代次未纳入全量/段缓存键校验导致旧配置结果按新代次驻留），修复模式为「入口快照定 revision/代次，回调复核同源再写缓存；无快照回退入口起点 revision」。
