# 4.411 引擎启动时延治理（启动分段计时 · 分档并发闸与空闲挂起 · Antigravity 1:1 温备进程池 · OMP 模型预校验零阻塞 · 远端单引擎配置快照）

## 背景与判据

用户反馈：**新建对话、或从侧栏切到历史对话时，「引擎启用」要等很久**。定位依据是主进程日志 `session / engine runtime ready` 的 `ms` 与「spawn → ready」的差分：

- 冷启动耗时集中在 **preflight（CLI 探测/账号选号/目录预热）→ 启动排队 → 子进程 spawn + 握手**三段，而原来的排队与节流是「先等槽位再等间隔」的串行叠加，多开对话时重进程互相挤占；
- **空闲挂起策略对所有引擎一刀切**：共享宿主（kimi/dsh/opencode）与每会话独立子进程（antigravity/omp/codex/pi/claude）共用同一 TTL 与同一常驻上限，轻量共享适配器会把重进程名额挤掉，等用户切回来又要整段冷启动；
- **Antigravity / OMP 是每会话独立子进程**（`restartCost: 3`），每次切会话都要重新 spawn ACP/CLI 进程并重新握手，是切历史会话最大的固定开销；
- OMP 启动前会做「模型可用性」与「恢复模型对齐」两次目录检查，缓存过期时整链阻塞在目录探测上；
- 远端（手机端）新建会话与 `listAvailableEngines` 会把全 8 引擎目录全量探测一遍，设置页强刷与在途探测还会互相覆盖较新结果。

判据结论：**属功能设计遗漏补齐**（原设计缺「启动分段可观测」「按引擎代价分档的并发闸与挂起预算」「重进程温备复用」「目录读取的单引擎快照与并发合并」四项），不是单点逻辑 bug。

## 关键落地

### ① 启动分段可观测（`sessionStartGate.ts` / `sessionRuntimeLifecycle.ts`）

- `buildRuntimeReadyLogPayload()` 统一输出 `ms / totalMs / preflightMs / queueMs / gapMs / startupFactsMs / buildMs / adapterStartMs`，排队等待与节流等待分开记账，可直接看出「慢在排队还是慢在 spawn」。
- 递归自愈重试必须透传 `outerTiming`，否则重试会丢掉 preflight/排队口径；`captureStartEnqueueSnapshot()` + `isStartEnqueueStillCurrent()` 在 preflight 后与拿到启动许可后各复核一次代际/关闭态，**排队期间被关闭的会话不会被后台拉起**。

### ② 按引擎代价分档的启动并发闸（`SessionStartGate`）

- 双通道：`processModel === 'per-session' && restartCost >= 2` 走**重通道**（`MAX_CONCURRENT_SPAWNS = 2` + `SPAWN_MIN_GAP_MS = 800`），其余（共享宿主与低代价引擎）走**轻通道**（`MAX_CONCURRENT_LIGHT_STARTS = 6`，无节流），两类不再互相堵。
- 重通道的并发槽与 800ms 节流**合并为一次预留**：入队/直通即刻占位，`spawnAt = max(now, last + gap)` 只预留「发射时刻」而不额外等一轮 `gapMs`（旧实现在拿到槽位后还要再等一个完整间隔）；对系统时钟回拨做收敛保护，避免长时阻塞。
- `release()` 直接把槽位移交给队首，不再「先减计数再唤醒」造成并发数短暂超过 2。

### ③ 空闲挂起按引擎分档（`EngineRuntimePolicy`）

- `EngineRuntimePolicy { processModel, idleTtlMs, restartCost }` 进 `EngineDescriptor` 单一真源，8 引擎逐一登记：`antigravity` / `omp` = per-session + 30min + cost 3；`codex` / `pi` = per-session + 10min + cost 2；`claude` = per-session + 10min + cost 1；`dsh` = shared-host + 10min + cost 2；`kimi` / `opencode` = shared-host + 10min + cost 1。
- `selectIdleAdaptersToSuspend()`：各引擎按自身 `idleTtlMs` 判过期；per-session 与 shared-host **分池计上限**（`MAX_RESIDENT_ADAPTERS = 6` / `MAX_RESIDENT_SHARED_HOST_ADAPTERS = 16`）；超上限时按 `restartCost ASC, adapterLastUsedAt ASC` 先淘汰低重启代价引擎。
- `canSuspendAdapter(s, ignoreDesktopFocus)` 新增「忽略桌面焦点保护」分支，供换号/凭据变更强制挂起该槽空闲适配器时使用；常规 `sweep` 仍保留全部忙碌/审批/后台任务保护。

### ④ Antigravity 1:1 温备进程池（`antigravityAcpStandbyPool.ts` → `AntigravityAdapter`）

- **准入键**：`buildAntigravityStandbyKey()` = 账号槽 + 凭据指纹 + CLI 版本 + CLI 路径/环境身份；池容量默认 `STANDBY_MAX_GLOBAL_ENTRIES = 2`，单条空闲 `STANDBY_IDLE_TTL_MS = 8min`、最大寿命 `STANDBY_MAX_AGE_MS = 20min`、最多复用 `STANDBY_MAX_REUSES = 8` 次、补池延迟 `1.5s`、启动超时 `30s`。
- **凭据真源**：`readAntigravityCredentialFingerprint(env)` 异步 `stat` OAuth token 文件取指纹（零同步 FS 阻塞）；`claim()` 汇合 inflight 后、`warmOne()` 入池前、`warmNow()` 取用前都重读磁盘指纹，过期描述符一律拒收。
- **代际令牌**：`AntigravityStandbyGenerationToken { generation, slotGeneration }` 在 `start()` 首个 `await` 前捕获，贯穿 `claim`（ready + inflight）/`recycle`/`scheduleReplenish`（入参 + 回调二次校验）；令牌失效直接抛错中止，**绝不复用旧 spec 冷启**。
- **换号隔离**：`accountPool` 新增 `onSlotCredentialsChanged`（登录成功、外部刷新自愈两处同时 `bumpCredVersion` + 播报），插件门面 `invalidateStandbySlot` 作废该槽池内进程并挂起该槽空闲适配器；CLI 变更经 `onAntigravityCliPresenceInvalidated` 立即销毁旧进程。`isSlotTransitioning()` 覆盖 `logins` / `loginInFlight` / `retiringSlots` 三态，`cancelSlotUsage` 等待窗内不会被选到旧号。
- **池内进程能力**：`AcpProcess` / `AntigravityAcpProcess` 补 `exited`、`setOnExit()`（运行期重绑退出回调）、`rebindHandlers()`（移交时原子替换 client 处理器）、`clearStderrTail()`（跨代清尾防失败归因串味）。
- **启用面**：`antigravity.plugin` 仅在「非只读 + 无 runtimeWire + 无额外根 + 凭据隔离未关闭 + 非 Dev Harness + 非测试环境」时注入 `standbyPool`，其余路径保持一次性进程语义。
- 槽位定时器按 `{ timer, slot }` 精确登记清理，避免 `invalidateSlot(1)` 误伤 `slot 10`。

### ⑤ OMP 启动前零阻塞（`ompRuntimeSync.ts` / `OmpAdapter.ts`）

- `validateModelBeforeSpawn()` 只在**新鲜缓存**（`peekOmpCatalogCached` 且 `!stale`）时零阻塞直通；缓存过期、缺席或命中失败冷却时才整链最多强刷一次（守契约 173），不再每次启动都走一遍目录探测。
- `ensureResumeModel()` 的恢复模型对齐只在**非只读**会话下发 `set_model`（`OmpRuntimeSyncHost.getReadOnly`）。
- `readSavedResumeModelAsync()` 多读前 1 字节判断偏移是否恰好落在行首，且仅在尾部存在显式非 fallback `model_change` 时提前返回，与 `extractOmpSavedResumeModel` 逐分支严格等价（避免窗口外显式 `model_change` 被窗口内 assistant `message` 覆盖）。
- `OmpAdapterOptions.preferredModelId`（`ompWire.ts`）作为模型不可用预校验的回退默认模型。

### ⑥ 远端单引擎配置快照与聚合目录并发一致（`engineCatalogFacade.ts` / `rpcSessionRoutes.ts` / `rpcHandler.ts`）

- 新增 `isEngineAvailable(engine, force, settings)`（单引擎可用性），远端 `session.create` / `forkToEngine` 不再为判一个引擎拉全 8 引擎目录。
- `loadSingleEngineConfigSnap()` 返回值加 `invalidated`：水合遇 `invalidated` 放弃提交，`isEngineAvailable` / `sessionGetProviderCatalog` 自动重试一次且仅非 `invalidated` 才写配置快照。
- 反竞态：拆开 `fullSnapLoadGen` 与 `enginesLoadGeneration`；引入 `singleEngineCommitSeq`（仅单引擎缓存提交时递增）+ `singleEngineSnapLoading`（在途集合维度含 `invalidateFull`）。全量探测提交前比对目标引擎的提交序号与在途集合，命中陈旧只**合并**已落地的较新单引擎切片，不整体覆盖 `enginesCache`；SWR 刷新也不再清空 `enginesCache`（`listAvailable` 秒回）。
- 显式强刷不再误 join 在途 SWR 后台刷新、也不连坐无关引擎的在途单引擎读；显式单引擎强刷同步清聚合目录与 segment 缓存。

## 关键文件

- 会话/启动：`src/main/engine/session/sessionStartGate.ts`、`sessionRuntimeLifecycle.ts`、`sessionCoordinatorAssembly.ts`、`src/main/engine/SessionManager.ts`
- 引擎插件与策略：`src/main/engine/plugins/types.ts`、`plugins/index.ts`、各 `*.plugin.ts`
- Antigravity：`src/main/engine/antigravity/antigravityAcpStandbyPool.ts`、`AntigravityAdapter.ts`、`AntigravityAcpProcess.ts`、`antigravityRecovery.ts`、`antigravitySessionRecovery.ts`、`resolveAntigravity.ts`、`src/main/providers/antigravity/accountPool.ts`、`ports.ts`、`src/main/engine/acp/acpProcess.ts`
- OMP：`src/main/engine/omp/ompRuntimeSync.ts`、`OmpAdapter.ts`、`ompWire.ts`、`ompShared/resolveOmp.ts`、`omp/identity.ts`
- 远端目录：`src/main/engine/engineCatalogFacade.ts`、`src/main/remote/rpcSessionRoutes.ts`、`rpcSessionControlHandlers.ts`、`rpcHandler.ts`

## 设计约束与避坑

- **温备 / 池化进程的隔离键**必须覆盖账号槽 + 凭据指纹 + CLI 版本/路径代际（`buildAntigravityStandbyKey`），凭据指纹异步读盘并在 claim 汇合、入池、取用三处复核；任何「按槽位号直接复用旧进程」的写法都是串号隐患；槽位索引键必须整键匹配（`slot:1` 不得清理 `slot:10`）。
- **单引擎配置快照与全量探测的并发提交**必须按「提交序号 + 在途集合」合并，禁止整体覆盖较新结果；`invalidated` 结果禁止提交并由调用方重试一次；SWR 后台刷新不得清空已可用目录（否则 `listAvailable` 从秒回退化为全量探测）。
- **启动并发与挂起策略只认 `EngineRuntimePolicy` 单一真源**：新增引擎必须登记 `processModel` / `idleTtlMs` / `restartCost`，禁止在会话层按引擎名硬编码并发数或 TTL。
- 上述三条属本次设计的共性约束；`docs/agents/engine.md` 体积棘轮当前零余量，故本次未登记为编号契约（待该文件腾出预算或改由门禁脚本承担时补登记）。

## 验证

- 定向单测：`antigravityAcpStandbyPool.test.ts`（10）、`AntigravityAdapter.test.ts`（70）、`sessionRuntimeLifecycle.test.ts`（9）、`ompRuntimeSync.test.ts`（10）、`rpcHandler.warmUp.test.ts`（9）、`engineCatalogFacade.test.ts`（30）、`accountPool.test.ts`（104）、`rpcHandler.engineSwitchPlan.test.ts`（10）、`rpcHandler.antigravitySwitch.test.ts`（9）全绿。
- 门禁：`arch-budget-guard`（新增越界 0、基线增长 0）、`perf-hygiene-guard`（无新增性能债）、`oxlint`（触及文件 0 warning / 0 error）、`tsc --noEmit -p tsconfig.node.json`（本任务文件 0 error）。
- 按契约 417 **未跑全量单测**；完整桌面/移动端 UI 链路**待用户实测**。

## 待用户实测（最小步骤）

1. **多开冷启动排队**：连开 3 个 Antigravity 对话，期望日志 `engine runtime ready` 出现 `queueMs / gapMs` 字段，重进程 spawn 间隔 ≥800ms、并发 ≤2，期间关闭第 3 个不会被后台拉起。
2. **切历史会话秒开**：同一 Antigravity 账号下先打开会话 A 再切到会话 B（8 分钟内），期望 B 直接复用温备进程、`engine runtime ready` 的 `adapterStartMs` 明显低于首次。
3. **换号隔离**：槽位 1/2 有活跃或温备会话时重登换号或外部刷新 `agy` 凭据，期望旧温备与空闲旧号会话立即挂起/销毁、新对话不串号。
4. **OMP 恢复**：恢复 >128KB 长历史会话与只读 sidechat，期望模型一致、只读分支不发 `set_model`、启动不再卡目录探测。
5. **远端设置强刷**：手机端设置页打开模型目录的同时触发 `session.getProviderCatalog({force:true})`，期望刷新结果不被在途旧全量探测覆盖。

## 行为口诀

**「启动先分段记账（preflight/排队/间隔/spawn 分开算）；重进程双通道限流并只预留发射时刻；挂起按引擎代价分档分池；重进程能温备就温备，但温备键必须带账号凭据指纹与 CLI 版本，换号即作废；目录读取优先单引擎快照，全量提交只合并不覆盖」**。
