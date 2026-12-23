# 4.406 八引擎模型列表加载态统一与双端共享加载行（跨引擎共性收口 · 契约 868）

> 关联契约：[`docs/agents/process.md`](../../agents/process.md) 868（模型列表加载态单一真源与共享加载行）、[`docs/agents/remote.md`](../../agents/remote.md) 380（远端 `models.pending` 投影）、[`docs/agents/process.md`](../../agents/process.md) 455（shared-ui 纯表现组件）；代码提交 `da2de4ab`；周变更 [2026-W52](../changelog/2026-W52.md)。

## 1. 背景与判据

用户反馈：新对话引擎启动时点开模型列表，OMP 有 loading 效果，DSH 与 Claude Code 都没有，要求各引擎统一行为并把公共能力抽取复用。

判据：**功能设计遗漏（跨引擎共性状态未统一收口）+ 架构收口**。旧实现只有 OMP / OpenCode 两个加载位且分别写死在桌面 `useModelPicker.ts`（`ompLoading` / `ocLoading`）与 `chatRuntimeFlags` 非响应式模块变量中；其余六引擎没有统一异步目录加载判据，新建会话未配置默认模型时 `meta.modelId === ''`，启动缓冲窗口内 `uiModels.available` 为 `[]`，`runtimeLoading` 又要求 `Boolean(current)`，于是直接渲染 `null`，模型位整块消失；同时 OMP / OpenCode 在 `idle` 空候选时又会因「非 closed/error」口径永久转圈。

## 2. 分层设计与公共能力

### 2.1 共享纯状态机 `src/shared/modelLoading.ts`

- **`isEngineCatalogLoading(engine, entries, opts)`**：按 `EngineModelCatalogSource` 穷举查表覆盖全部 8 引擎（`claude-aliases` / `codex-config` / `kimi-catalog` / `opencode-catalog` / `omp-catalog` / `pi-probe` / `dsh-catalog` / `antigravity-probe`），新增引擎只需登记表项；`treatUnloadedAsLoading` 显式区分「挂载即自动拉取的首帧未落地」与「已失败/已结算空目录」。
- **`resolveModelListLoading(input)`**：以判别联合拆开两种运行环境 ——
  - `mode: 'local'`（桌面）：持有 runtime 与本地目录缓存，启动期 `starting && runtimeAvailableCount === 0` 推导 `runtimePending`；
  - `mode: 'remote'`（手机）：类型层面强制只信主进程投影的 `models.pending`，严守契约 380，禁止按 `sessionStatus` 本地复算（否则空闲空候选永久转圈）。
- **正交拆分**：`runtimePending`（启动期未收到运行时候选）、`catalogLoading`（异步目录仍在拉取）与 `disableChoices`（仅禁用启动期由 `current` 合成的兜底占位项）分离，并返回结构化 `phase`（`ready | runtime-starting | catalog-loading | both`）；已有静态目录/运行时候选时只展示非阻断加载行，不禁用已有选项。
- 该模块 R2 纯净（零 React / DOM / Node），`isEngineCatalogLoading` / `resolveModelListLoading` 已加入 `scripts/check-reuse.mjs` R1 denylist 防端内重写。

### 2.2 跨端纯表现组件 `src/shared-ui/components/ModelLoadingRow.tsx`

- 共享层持有 DOM 结构与语义属性（`data-model-loading=""`、`role="status"`、`aria-live="polite"`、spinner 包 `aria-hidden` 避免双播报、`text-ink-soft` 满足双端五套主题 AA 对比度），变体 `list` / `list-compact` / `footer` 正交单一枚举。
- 已登记 `scripts/shared-ui-registry.json`；两端薄 `memo` 适配器注入本地化文案与 `BrandSpinner`：
  - 桌面 `src/renderer/src/components/ModelLoadingRow.tsx`（默认 `ocModelLoading`）
  - 移动端 `mobile/src/components/ModelLoadingRow.tsx`（`list-compact`，默认 `loading`）
- 加载按钮触发器 `ModelPickerLoadingTrigger` 保留原生 `<button>` 语义（`aria-haspopup` / `aria-expanded` / `aria-busy`），`role="status"` 的 `sr-only` 播报放在按钮外且展开菜单后不再重复；XAgent 浮层同样将 `role="status"` 移出 `<button>` 并避开 `divide-y` 容器。

### 2.3 桌面统一订阅 hook `src/renderer/src/hooks/useEngineCatalogLoading.ts`

- 以**单一**原始布尔选择器订阅 `chatStore`（避免无关引擎加载位抖动触发重渲染），委托 `@shared/modelLoading` 穷举查表；支持 `scope: 'session' | 'pool'`、Antigravity 账号槽、Codex 会话级 Provider ID 与 `treatUnloadedAsLoading`。
- `kimi-catalog` 严格隔离到 `scope: 'pool'`（Kimi 会话内模型来自 runtime `uiModels.catalog`，不因池级刷新闪加载）；Antigravity 目标键推导 `antigravityCatalogTargetKey` 上移 `@shared/antigravity` 单源，杜绝键格式漂移。
- 补齐响应式加载位：`ompCatalogLoading` / `opencodeCatalogLoading` / `piCatalogLoading` / `antigravityCatalogLoading`（按 `pool` / `active` / `slot:<n>` 分键）进入 `chatStoreTypes` / `chatStore` 初始态，并从 `chatRuntimeFlags` 移除旧的 `ompCatalogLoading` / `opencodeCatalogLoading`。

### 2.4 目录加载器健壮性收口

- 桌面 store（`chatStoreCatalogInit.ts` / `chatStoreSessionActions.ts` / `piCatalogLoader.ts` / `antigravityCatalogLoader.ts`）：
  - `loadOpencodeCatalog` / `loadKimiCatalog` / `loadDshCatalog` 抽出统一 `runCatalogSlot`（先置 `loading: true` 与清错再调用 IPC；同步抛错不会闪回 loading 或抹掉错误态；并发 `force` 以递增代次作废旧响应；`inFlight` 只保存最新代次）；
  - `loadOmpCatalog` 先置 loading、自愈前不提前落盘残缺 fast 目录，并把外层等待 self-heal `handoff` 的 `wrapped` promise 存入 `inFlight`（自愈期间提前合流的调用方也等到 full 结束）；缺 `codebuddy` 自愈只触发一次；
  - `loadCodexProviderCatalog` 按 `providerId` 隔离 loading，`finally` 按代次兜底清理，迟到旧响应不再回写或泄漏返回值；
  - `pi` / `antigravity` 先置 loading、校验代次后再调用探针与写入 `inFlight`；`antigravity` 冷态总集可先展示本次结果、已有非空总集不被滞后旧响应覆盖，并提供 `clearIdleAntigravityCatalogLoading` 清理失效目标；
  - `onOpencodeCatalogUpdated` / `onDshCatalogUpdated` 忽略残缺/错误/`settled:false` 推送，有效推送推进代次并清零 loading；`resetAllAntigravityCatalogs` 清理陈旧错误态与空闲 loading 位。
- 主进程：
  - `DshCatalog` 增加 `fetchSeq` / `refreshSeq` / `latestCatalog`：同代慢旧响应不得覆盖新缓存或广播陈旧目录；空模型/降级 presets 结果不钉死在 gen 缓存，允许后续重试自愈；
  - `OpencodeCatalogWatcher` 增加 `catalogRefreshSeq`（服务退出 / 目录刷新 / 漂移重启均推进），`runDriftCheck` 补 `settled !== false` 与重启后 `gen` 重检；
  - `DshAdapter` 首拉目录遇 error 或空模型跳过 `acceptCatalog`，不再发出空 `models.update` 帧，并在目录推送后阻止滞后首拉覆盖。

### 2.5 消费端统一与边界对齐

- 桌面 `useModelPicker.ts` / `ModelPickerViews.tsx` / `Composer.tsx`：移除硬编码 `ompLoading` / `ocLoading`，统一消费 `useEngineCatalogLoading` + `resolveModelListLoading` + `ModelLoadingRow`；空候选态改为可点击的 `ModelPickerLoadingTrigger`；`modelPickerFallback.ts` 补齐 `dsh-catalog`（与 `opencode-catalog` 同口径，`omp-catalog` 仍不拿静态目录冒充运行时候选）；`modelPickerHelpers.ts` 的 `catalogPending` 与 `disableChoices` 对齐。
- 移动端 `mobile/src/components/SessionToolbar.tsx`：改走 `resolveModelListLoading({ mode: 'remote', remotePending, disableProvisional: true })` + `ModelLoadingRow`；仪表盘裸 `BrandSpinner` 包 `aria-hidden` 并配本地化 `role="status"`（`t('loading')`）。
- Codex 跨 Provider：桌面 / 移动端统一 `effectiveBrowsingProviderId` 回退（被移除的浏览中 Provider 自动回落当前 Provider 并同步状态，避免 live 重加回跳），`authUnknown` 允许浏览与切换（桌面 `handlePickModelOrProvider` 与移动端对齐），`codexEmptyLoading` 仅针对空目录，搜索过滤为空不误判整表加载；`canUseCustomModel` 在空目录加载期间仍可用；已有非空候选但搜索无匹配时在加载行之外仍显示 `ocNoMatch`。
- `SettingsModelVisibility.tsx` 的目录错误/重试与加载态查表穷举（`Record<EngineModelCatalogSource, CatalogMeta | undefined>`），加载中复用 `ModelLoadingRow`（`!px-0` 对齐标题左轴）。
- `sessionRuntimeSelect.ts` 空串边界：`selectThinking` 使用 `activeModel = currentModelId || modelsCurrent` 解析思考档兜底；`canonicalizeList` 过滤空串，防止上游空串把 `provisional` 误置为 `false`。

## 3. 关键文件

- 共享层：`src/shared/modelLoading.ts`、`src/shared/modelLoading.test.ts`、`src/shared-ui/components/ModelLoadingRow.tsx`、`src/shared-ui/components/ModelLoadingRow.test.tsx`、`src/shared/antigravity.ts`、`src/shared/sessionRuntimeSelect.ts`
- 桌面：`src/renderer/src/components/ModelLoadingRow.tsx`、`src/renderer/src/hooks/useEngineCatalogLoading.ts`、`src/renderer/src/store/{chatStoreTypes,chatStore,chatStoreCatalogInit,chatStoreRuntime,chatStoreSessionActions,piCatalogLoader,antigravityCatalogLoader}.ts`、`src/renderer/src/components/modelPickerFallback.ts`、`src/renderer/src/components/composer/{useModelPicker.ts,ModelPickerViews.tsx,XAgentPopover.tsx}`、`src/renderer/src/components/Composer.tsx`、`src/renderer/src/components/SettingsModelVisibility.tsx`
- 移动端：`mobile/src/components/ModelLoadingRow.tsx`、`mobile/src/components/SessionToolbar.tsx`
- 主进程：`src/main/engine/dsh/{DshCatalog.ts,DshAdapter.ts}`、`src/main/engine/opencode/OpencodeCatalogWatcher.ts`
- 门禁/注册表：`scripts/shared-ui-registry.json`、`scripts/check-reuse.mjs`

## 4. 测试与验证（按契约 417 未跑全量）

- 新增/补强测试：`src/shared/modelLoading.test.ts`、`src/shared-ui/components/ModelLoadingRow.test.tsx`、`src/renderer/src/hooks/useEngineCatalogLoading.test.tsx`、`src/renderer/src/store/{chatStore.ompCatalog,chatStore.opencodeCatalog,chatStore.dshCatalog,chatStore.codexCatalog,piCatalogLoader,antigravityCatalogLoader}.test.ts`、`src/main/engine/dsh/DshCatalog.test.ts`、`src/renderer/src/components/{modelPickerFallback,Composer.modelPicker,SettingsModelVisibility}.test.*`、`src/renderer/src/components/composer/XAgentUi.test.tsx`、`mobile/src/components/SessionToolbar.modelPending.test.tsx`、`src/shared/sessionRuntimeFold.test.ts`。
- 覆盖要点：全 8 引擎 `starting` 空模型统一转圈与可点击加载触发器；DSH 异步目录加载/失败/强刷在途/未拉取语义；OMP/OpenCode `idle` 空候选不恒亮；OMP 自愈期间合流等待；Codex 多 Provider 切换、`authUnknown`、`codexEmptyLoading` 与搜索无匹配；同步抛错与并发 `force` 代次竞态；推送过滤与迟到响应作废；DSH 同代并发覆盖防护与降级不缓存。
- 终态结果：
  - 定向 Vitest：相关测试文件全部通过（含 `piCatalogLoader` 6/6、`Composer.modelPicker` 31/31、`SessionToolbar.modelPending` 8/8、`XAgentUi` 7/7 等终态复跑）。
  - 接缝包 `node scripts/run-seam-tests.mjs`：命中 `engine-pipeline-conformance` / `top-rails-composer` / `performance-budgets`，**51 文件 / 774 用例通过**；`engine-lifecycle-guard` 与 `arch-hub` OK；`check-deps` 仅报并行会话的 `src/main/ipc/engine.ipc.ts -> src/main/engine/kimi/KapServerHost.ts`。
  - 四套增量 `tsc`（node / web / mobile / tests）：本任务改动面 0 错误，仅并行会话 `src/main/browser/screenshotTool.ts:1344`。
  - 静态守卫：`hooks-guard`、`check-reuse`（含 `--selftest`）、`ui-guard`、`airspace-guard`、`check-engine-literals`、`oxlint` 通过；`arch-budget-guard` 本任务文件 0 越界（仅并行会话 `mobile/src/store/remoteStore.ts` 401/400、`src/main/engine/session/sessionPromptCoordinator.ts` 423/400）。
- 审核过程：3 轮多路独立只读子代理审核（架构与复用 / 异步竞态 / 八引擎与双端契约 / UI 无障碍与测试质量 / 范围卫生），发现的 P1/P2 与可操作 P3 均逐项修复并补测。

## 5. 待用户实测（最小验收步骤）

1. 分别新建 OMP / DSH / Claude Code 对话（未设默认模型与已设默认模型各一次）：引擎启动中底栏模型位统一显示可点击加载触发器，点开可见「模型加载中…」加载行；仅 `current` 兜底项禁用，已有静态目录候选仍可点击；就绪后加载态自动消失。
2. DSH 冷启动期间打开模型列表：目录拉取期间持续显示加载行，返回后自动列出真实模型；空/失败目录不永久转圈。
3. OMP / OpenCode 会话进入 `idle` 且目录已加载（即使运行时候选为空）后打开模型列表：不再出现永久转圈。
4. 桌面 XAgent 浮层切换到尚未拉完目录的引擎（如 DSH / OMP / Pi）：模型行与模型列表顶部出现统一加载行，读屏只播报一次「模型加载中…」。
5. Codex 多 Provider：切换到拉取中的空 Provider 时只显示一条「正在获取该 Provider 模型列表…」且 switcher 不重复转圈；`authUnknown` Provider 可浏览并切换模型；搜索无匹配时自定义模型入口与无匹配文案正确。
6. 手机端启动期打开模型面板：`models.pending === true` 时仪表盘主模型行旁与列表顶部显示加载态且只有一个本地化 `status` 播报；无 `pending` 时不显示。

## 6. 行为口诀

**「加载态只认共享状态机：本地看启动期与目录位、远端只信 `models.pending`；加载行只画 `ModelLoadingRow`；加载器先置 loading 再用代次与在途守卫；旧响应、同步抛错、迟到推送都不得污染新状态」**。
