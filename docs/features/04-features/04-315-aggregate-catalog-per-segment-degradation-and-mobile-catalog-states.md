# 4.315 聚合引擎目录各段独立降级与手机端目录态收口（分段预算 · 载荷契约 · 就绪自愈作废 · CronSheet 四态与 defaultEfforts 兜底）

> 2026-09-27 落地 · 手机端定时任务编辑面板（`CronSheet`）的模型下拉退化为「只有一个模型」、思考深度整行显示「该模型不支持自定义思考深度」。根因是聚合 RPC `engine.settingsCatalog` 被**单个慢段/挂段拖死**：`Promise.all` 等齐 opencode / omp / dsh 三段，而 dsh 段会 `await host.ensure()`（就绪上限 75s、失败要等子进程 exit），opencode 段**没有 `.catch`**（其 `getCatalog()` 首行同样 `await ensure()`，30s 超时或启动失败时 reject 会拖垮整包）。属「聚合目录只按『全段齐备』单一形态规划，未按『任一段可缺席』规划」的功能设计遗漏与跨端目录态收口（与 §4.96 手机端设置页引擎默认配置、§4.53 手机 PWA 远程控制、§4.95 移动端定时任务同源）。

## 背景与根因

### 1. 聚合目录被单段拖死（实测 57.6s / 64.4s / 75.5s）

`buildEngineSettingsCatalog` 用 `Promise.all` 并发拉三段，**任一段慢即整包慢**。dsh 段 `DshCatalogService.get()` 首行 `await this.host.ensure()`，就绪行上限 `READY_TIMEOUT_MS = 75_000`，失败要等子进程 exit 才 reject（本机实测：健康冷启动 spawn→ready p50 23.8s / max 39.7s；启动失败 spawn→exit p50 12.9s / max 80.4s）。

主进程日志实证四次 `engine.settingsCatalog` 的返回时刻与 `dsh web exited` **对齐到毫秒**（57.6s / 64.4s / 10.1s / 12.9s），其中 57.6s 已逼近手机端 60s 客户端超时。而该 RPC 的 54 次调用里 p50 = 1ms（缓存命中）—— 正常态是**瞬时**的，被单段拖到分钟级完全不可接受。

### 2. opencode 段的并列根因（无 `.catch`）

omp / dsh 两段都写了 `.catch(() => null)`，**唯独 opencode 段没有**。而 `OpencodeServerHost.getCatalog()` 首行同样 `await this.ensure()`，其就绪上限 `READY_TIMEOUT_MS = 30_000`，超时或提前退出时**会 reject** → `Promise.all` 整体 reject → 整个聚合 RPC 报错、目录恒空。既有测试不传 `opencodeHost`，该路径从未被覆盖。

### 3. 手机端的两个症状精确对应目录为空

目录拿不到时（`CronSheet.tsx`）：`engineModels` 为空 → 模型下拉只剩「跟随默认 + 已存 modelId」（已存值经 `unshift` 兜住、`modelDisplayLabel` 去 provider 前缀，故截图里显示 `global:deepseek-v4.1-flash` 而非存库的 `workbuddy/global:deepseek-v4.1-flash`）；`effortOptions` 为空 → 整行走「该模型不支持自定义思考深度」。**症状是「退化窗口长达 57s，与永久坏掉在用户感知上不可区分」**。

### 4. 附带缺口：`defaultEfforts` 兜底未被消费

服务端 `engineDefaultEfforts`（`@shared/engineModelCatalog`）专门为「未选模型 / 模型不在目录」这一档下发引擎级兜底档位（codex 四档 / claude 五档 / omp `off,auto`），注释明说「手机端缺这层兜底时『默认模型保持跟随』就永远改不了思考深度」，但只有 `SettingsPage` 消费了，`CronSheet` 未消费。

---

## 落地细节

### ① 主进程：分段预算 + 载荷契约 + 自愈作废（`src/main/remote/rpcHandler.ts`）

1. **分段硬预算**（导出常量便于测试单源引用）：
   - `DSH_CATALOG_BUDGET_MS = 5_000`：只覆盖「dsh 服务已在跑（`ensure()` 立即返回）时的本地目录 RPC」。**取值依据**：实测暖路径（ready → 目录拉取）n=16 全部 ≤0.1s，5s 有 50 倍余量；冷启动 p50 23.8s 一律不等，改由其就绪后的自愈作废兜。调大该常量只会让每次调用都多等，不会提高 dsh 段的命中率。
   - `OPENCODE_CATALOG_BUDGET_MS = 15_000`：其自身 HTTP 拉取超时是 12s，15s 覆盖正常路径并把「挂住不退出」从 30s 收到 15s。
   - **omp 不加包装**：`fetchOmpCatalog` 内部已有 15s 硬超时且**恒 resolve**（超时也返回 `{models:[], error}`），已是硬上界。
   - 统一经 `settleSegment(p, budget, label)` 结算：超预算/失败一律收敛为 `null`（= 本次没有该段），绝不向上抛。**被放弃的原 promise 仍在后台跑完并落各自进程级缓存**（三段缓存都写在**内层** promise 上），这正是自愈的前提。
2. **opencode 段补 `.catch(() => null)`**：修掉与 dsh 并列的第二条根因。
3. **载荷契约**：`out[engine]` 仅在「段结果可用」时写入 —— 判据 `segUsable(engine)`：
   - `null`（超预算 / 未注入该 host）→ **不可用，不下发该键**；
   - 带 `error` 但有 `presets`（仅 dsh 可能）→ **可用但 models 空**（dsh 的 preset 清单搭本目录的车下发，整键省略会让手机新建页的模式选择器从「Standard/Minimal 兜底」变成「无清单」；preset 与模型目录本就各自降级）；
   - 带 `error` 且无 presets → 不可用；
   - **真实空目录**（无 error、models 为空）→ 可用，如实表达「确实没有」。
   手机端据此区分「确实没有该引擎目录」与「这次没拿到」——后者走「目录刷新失败 + 重试」而不是撒谎成「该模型不支持」。
4. **就绪自愈作废**：`buildEngineSettingsCatalog` 返回 `{ data, pending }`（`pending` = 被放弃段的**原始 promise**，非 settle 包装后的那个 —— 包装后的在预算到点即 settle 为 `null`，挂它自愈永不触发）。`engineSettingsCatalog` 在写入缓存后注册：落地值满足 `!error && models.length > 0` **且**缓存仍是本次那一份（身份守卫，防 force 并发覆写误清新值）时作废聚合缓存。
   **判据必须看落地值而非「有没有 resolve」**：三个数据源都把失败编码为 resolve 的 `{models:[], error}`（不是 reject），若按 resolve 就作废，则 dsh 持续慢失败（其 `dshRpc` 超时 12s > 5s 预算）时缓存会被反复作废、每次调用都重付预算 —— 比不加这层更糟。
5. **新增加法参数 `refresh`**（`engine.settingsCatalog` 的 params）：只绕**聚合缓存**，**不向各段传播 force**。手机端「重试」按钮用 —— 段级失败时若仍走缓存，60s 内重试永远得到同一份缺段目录；刻意不传播 force 是因为 opencode 段的 force 语义是「杀掉 serve 进程再拉」（`OpencodeServerHost.getCatalog(force)` 首行 `this.stop()`），一个重试按钮不该顺手结束在途回合。
6. `ctx.diag` 增补 `refresh` 成因字段。

### ② 手机端 CronSheet 目录四态（`mobile/src/components/CronSheet.tsx`）

1. **三态 state + 一次性 refresh 意图**：`catalogLoading` / `catalogFailed` / 计数（对齐 `SettingsPage` 既有范式）。「下一次请求是否由重试触发」用 **ref 承载 + 非空计数驱动 effect**（`catalogRefreshRef` + `catalogNonce`）：若把意图做成 state 且进 effect 依赖、再在 effect 内复位，**复位本身改变依赖 → effect 重跑 → 白发一次请求**；若用 `retry > 0` 恒真判据，则本组件在 `open=false` 时仍挂载、state 跨开关存活，用户点过一次重试后**本会话内每次重开面板都绕开聚合缓存**。
2. **`effortOptions` 补 `defaultEfforts` 兜底**：模型条目存在 → 用其 `efforts`；不存在（未选模型 / 模型不在目录）→ 用 `seg?.defaultEfforts ?? []`，与 `SettingsPage` 的取法逐字同构。
3. **契约 173 字面实现**：目录在途时模型与思考两个 `MobileSelect` 传 `disabled`，且 `value=''` 让 options 首项「加载中…」在触发钮上真实显示（`MobileSelect` 显示的是 `options.find(o => o.value === value)` 的 label，若 value 仍是已存 modelId，加载中占位永远显示不出来）。
4. **「不支持」分支门控**：仅当 `segReady && !catalogLoading && !catalogFailed` 才渲染 `cronEffortNotSupported` —— 目录在途/失败/段缺失时那句话是**对用户撒谎**。
5. **`catalogNotice` 覆盖两态**：加载中 → `BrandSpinner` + `t('loading')`；失败与「RPC 成功但该段未下发」→ 统一 `t('engineCatalogFailed')`（「模型目录加载失败」）+ 重试按钮。**刻意不用 `engineCatalogStale`**（「目录刷新失败，**以下为上次结果**」）—— 本面板段缺失时 `catalog` 仍是空对象、没有上次结果可展示，用它又是一句撒谎式 UI。
6. 两处模型-思考块（绑定模式「统一切换到」与无头任务）各渲染一次，保持对称。

### ③ 手机端 SettingsPage 段缺失可见性（`mobile/src/pages/SettingsPage.tsx`）

把「`catalog` 存在但 `catalog[selectedEngine]` 缺失且非在途」并入既有 stale 通知位（与 `catalogError` 共用同一渲染处），重试按钮同样走 `refresh: true`（首次不带、仅重试带，同款 ref+nonce）。

---

## 2026-11-17 补齐：Pi 段冷启动主动预热（功能设计遗漏）

### 症状与根因

用户附手机截图报「自动任务和赛马里，pi 为何加载不到模型列表」：`CronSheet` 的模型下拉只剩「跟随默认」、赛马角色面（`RaceFireSheet` / `RaceTuneSheet`）显示「暂无可选模型」、思考深度停在「加载中…」或退化为「不支持」，而目录 RPC 返回后 `catalog.pi` 依旧缺失。

聚合目录门面 `src/main/engine/engineCatalogFacade.ts` 的 `buildCatalog()` 为 opencode（`getCatalog`）、omp（`fetchOmpCatalogCached`）、dsh（`DshCatalogService.get`）、antigravity（注入的 `warmAntigravity`）四段都规划了**自源预热**，唯独 `pi` 段只在 `SEGMENT_BUILDERS` 里读一次进程内缓存 `getPiCatalog()`。而写入该缓存的只有两条路径：桌面开过 Pi 活会话（`PiAdapter.refreshModels` 里的 `rememberPiCatalog`）与桌面渲染层 IPC `pi:catalog-get`（`warmPiCatalog`）。手机端不持有本地目录、模型与档位全靠聚合 RPC，于是「宿主重启后没在桌面开过 Pi」= 手机端恒拿不到 `catalog.pi`。判据：**功能设计遗漏**（只按「缓存已有」规划 Pi 段，漏了「无活会话时主动探测」），非纯代码 bug。

### 改法

1. **门面主动预热（`src/main/engine/engineCatalogFacade.ts`）**：新增 `PI_CATALOG_BUDGET_MS = 15_000`；`buildCatalog()` 在 `snap.pi?.installed` 为真时并发 `warmPiCatalog({ explicitPath: settings.piCliPath, force: probeForce })`（`probeForce = force || refresh`，目录已缓存时探针零 spawn 直返），经 `piCatalogSnapshotFromProbe` 投影后与其它段共用 `settleSegment`：超预算先省略 `pi` 键；被放弃的原 promise 仍会落地缓存，`pending` 自愈链在落地值可用（非 error 且非空）时作废 60s 聚合缓存。`refresh=true` 透传 force 穿透失败冷却；未安装 Pi 不 spawn；探针失败（`{models: [], error}`）不下发该段。`BuildContext` 增 `piCatalog`，段构建器改按 `m.efforts` 取值。
2. **会话冷启动水合（`src/main/remote/rpcHandler.ts`）**：`hydrateEngineCatalog` 的 `'pi-probe'` 分支在已安装时同样先 `warmPiCatalog(...).then(piCatalogSnapshotFromProbe)` 并经 `settleSegment(PI_CATALOG_BUDGET_MS)` 结算，再按解析出的 `cliIdentity` 读 `getPiCatalog(identity)`；探针失败且无目录时不回落旧 authority，只投引擎自身的 efforts 兜底。
3. **桌面「设置 → 赛马」补齐懒加载（`src/renderer/src/components/SettingsRace.tsx`）**：任一角色（含 AI 初审 `preJudge`）引擎为 `pi` 且 store 无 `piModels` 时 `void loadPiCatalog()`（与 `RaceSetup` / `ScheduledView` / `RoleTuneDialog` 同构）。此前该入口只经 `useEngineCatalogs` 读聚合快照，从不触发 Pi 目录 IPC。

### 验证

- `src/main/engine/engineCatalogFacade.test.ts` 新增 1 例覆盖四态：已装 → 调 `warmPiCatalog({ explicitPath, force: false })` 并在超预算后省略 `pi` 段且其它段照常；迟到落地可用 → 自愈作废后下一次即带 Pi 模型与 `efforts`；失败（`error` + 空 models）→ 省略且 `refresh=true` 传 `force: true`；未安装 → 不调探针。
- `src/main/remote/rpcHandler.engineCatalogBudget.test.ts` 补 `engine.settingsCatalog` 端到端 Pi 段用例；`src/main/remote/rpcHandler.modelLabels.test.ts` 补 `session.warmUp` 冷启动探针水合（展示名 + 模型兜底列表）。
- `src/renderer/src/components/SettingsRace.piCatalog.test.tsx` 新增按需拉取用例（无 Pi 角色不拉取 / 有 Pi 角色且 store 为空时拉取）。
- 定向 `npx vitest run` **13 文件 / 84 例全绿**；`npm run typecheck` 四段 + 全链静态门禁通过。按契约 417 **未跑全量**；真机 PWA + 真实 Pi CLI 冷启动联调**待用户实测**。

## 验证与测试

- **新增主进程回归测试** `src/main/remote/rpcHandler.engineCatalogBudget.test.ts`（7 例）：预算内返回 + 载荷契约（断言 `'dsh' in catalog === false`）、预算边界（预算内落地保留 / 超预算落地缺席）、自愈作废、**错误值不作废**（反向钉死振荡回路）、dsh 带 error 但含 presets 仍下发、opencode 段 reject 不拖垮整包、`refresh` 语义且 **force 未被传播**。每用例 `vi.resetModules()` + 动态 import 规避模块级缓存共享导致的假绿。
- **新增手机端回归测试** `mobile/src/components/CronSheet.catalog.test.tsx`（6 例）：在途（含「加载中…」且不含「不支持」且选择器置灰）、就绪（档位可选）、兜底（回落 `defaultEfforts` 且保留已存 Max）、失败（可见提示 + 重试带 refresh）、段缺失（可见提示且不显示「不支持」）、`refresh` 一次性（重试过后重开面板参数回到不带 refresh）。
- **契约 203 可失败性反例自检**（逐条实测确认非假绿）：禁用自愈 → 自愈用例红；预算设 0 → 4 用例挂死超时（复现生产症状）；去掉 `defaultEfforts` 兜底 → 兜底用例红；删 ref 复位 → 一次性 refresh 用例红。
- `npm run typecheck` 三端零错误（含 hooks-guard / check-reuse R1R2R3 / ui-guard）；定点 `vitest run src/main/remote/ mobile/src/components/CronSheet mobile/src/pages/SettingsPage` 全绿。

## 附：dsh 源码树构建（环境修复，非本仓库改动）

本次症状的直接触发条件（dsh 启动即 exit 1，报 `client bundles not found`）源于 **dsh 源码树缺构建产物**：`packages/client/shortcuts/lib/client.js` 与 `packages/client/ui-shortcuts/lib/client.js` 缺失，需在该源码树跑 `pnpm run build` 补齐。**该修复不改变本仓库的健壮性边界** —— 源码树每次重建 / 切分支 / 清理都会再现，而本模块修的是「dsh 挂掉不再拖垮其它引擎的目录」：触发条件将来再出现时，手机端只会缺 dsh 段，omp / codex / claude / kimi / opencode / antigravity 照常可用。
