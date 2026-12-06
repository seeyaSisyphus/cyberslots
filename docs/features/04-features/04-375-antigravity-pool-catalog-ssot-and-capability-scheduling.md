# 4.375 Antigravity 池级模型总集唯一真源 —— 跨引擎选型 vs 对话内单槽隔离 · 新建会话按模型能力解耦调度

> 2026-12-06 落地 · 把「每个账号各看一份模型列表」收口成**池级总集唯一真源**：跨引擎入口（XAgent / 赛马 / 自动任务 / 设置页默认模型 / 预热配置）按全池并集选型，对话内模型与思考档严格只看当前绑定账号槽；新建会话开局按「目标模型 + 思考档」能力选槽，与运行期额度耗尽后的 `antigravityAutoSwitch` 彻底解耦。

## 1. 概述与设计背景

用户诉求：「agy 引擎不同账号看到的模型列表不一样，应该有个唯一真源取到模型列表总集，然后在 xagent 选择模型列表、自动任务等跨引擎选择模型时，按总集提供选择，再调度」。随后明确三条边界：

- **对话内模型选择器只显示当前账号的模型**，不混入其他账号的目录；
- **XAgent / 赛马 / 自动任务等独立渠道支持总集列表**，且与 `antigravityAutoSwitch` 无关；
- `antigravityAutoSwitch` **只控制已启动对话在额度耗尽后的切号**，不影响新建对话时的选槽。

核对当时实现：主进程已有「活跃槽 + 其他健康槽落盘缓存」的半套并集（`warmMergedCatalogForRemote`），但桌面 IPC 仍只返回单槽、手机端目录兜底按 `engine` 单桶存储、渲染层把总集与单槽塞进同一个 `antigravityModels`；新建会话（赛马 / XAgent / 无头定时任务）只按 `activeSlot` 或继承父槽规划，未把「模型能力」纳入开局选槽。

判据：**功能设计遗漏（4 处缺口）** —— ① 模型目录只按「单槽 / 单入口」规划，未规划跨账号池级总集这一唯一真源；② 桌面渲染层未规划「池级总集 / 单槽目录」两种语义的分桶，单槽加载会覆写全局列表；③ 新建会话只按默认槽 / 父槽规划，未规划「按目标模型 + 思考档能力选槽」，与运行期自动切号混为一谈；④ 手机端目录兜底按引擎单桶规划，未规划账号槽维度，冷会话交替打开会互相覆盖。

## 2. 池级总集唯一真源（主进程）

### 2.1 单一入口

`src/main/engine/plugins/antigravity.plugin.ts` 的 `fetchAntigravityAccountCatalogSnapshot` 是桌面 IPC、手机 RPC `engine.settingsCatalog`、XAgent 后端共用的唯一真源：

- **显式 `slot`（数字或 `'active'`）**：严格返回对应单个账号槽自己的目录，不合并他槽；槽不可用（未登录 / 受限 / 凭据未隔离）时返回空目录，绝不吐残留缓存。
- **缺省 `slot === undefined`**：返回池级模型总集 —— 先探测/读取可用活跃槽，再合并内存或落盘 `catalog-cache.json` 中**其余已配置、健康、凭据隔离**槽位的目录缓存。

### 2.2 合并与容错

- **归一化去重**：`mergeAntigravityCatalogModels` 按 `antigravityModelKey` 归一（大小写、vendor 前缀、旧 effort 后缀），保留更规范的 canonical slug，`displayName` / `description` / `defaultEffort` / `contextWindow` 缺项互补，思考档取有序并集。
- **防风控**：绝不在后台并发唤醒未探测的备用账号跑 ACP 探测，只消费既有内存/磁盘缓存。
- **健康过滤**：排除 `auth-required` / `restricted` / `unverified` / 未配置 / 非凭据隔离槽；主槽不健康时不读取其旧缓存。
- **CLI 版本准入**：合并与调度读取统一带当前 `expectedCliVersion`；版本失配的旧缓存安全缺席，不在后台补探。
- **降级容错**：CLI 未安装 / 路径解析失败时直接返回空目录，绝不把旧 `catalog-cache.json` 当有效总集；主槽探针失败但备用健康槽有有效缓存时，降级返回健康并集，并回填贡献缓存的 `cliIdentity` / `revision`，不沿用失败主槽的身份。

### 2.3 失效联动

主进程在以下时点作废跨引擎聚合目录（60s 缓存）与远端单槽缓存，并主动推送账号池快照：

- 槽位目录写入 / 失效 / 修剪（`onAntigravityCatalogChanged` / `onAntigravityCatalogForgotten`）；
- 槽位被移除、退出登录、受限、重登或同槽降级；
- `antigravityCliPath` 变更、CLI 升级 / 回滚、macOS 登录环境 PATH 就绪。

冷槽首次探测落地走 `invalidateEngineSettingsCatalog({ coldAntigravityPopulate: true })`：清既有旧缓存但不打断本次构建自身的探测与写缓存，避免「自己作废自己」卡空。

## 3. 桌面端：池级总集与单槽目录分桶

### 3.1 store 三桶

`src/renderer/src/store/antigravityCatalogLoader.ts` 与 `chatStoreTypes.ts` 把目录拆成三个互不覆写的桶：

- `antigravityModels`：**池级总集**，只供 XAgent / 赛马 / 自动任务 / 设置页默认模型 / 预热配置等跨引擎入口；
- `antigravitySlotModels[slot]`：按数字槽位分桶的单槽目录；
- `antigravityActiveSlotModels`：`'active'` 单槽目录（未绑槽会话使用）。

`antigravityModelsForSession(slice, slot)` 是对话内模型与思考档的唯一取数口，**绝不回落总集**；`antigravityMetadataModelsForSession` / `findAntigravityModelMetadata` 只允许「展示名 / 上下文窗口」这类元数据在单槽未命中时逐模型回落总集。

### 3.2 代次失效与在途竞态

- 每个目标（`pool` / `active` / `slot:N`）维护独立请求代次、在途合流项与脏标；`invalidateAntigravityCatalog` 失效时**递增代次 + 清在途**，标脏前发出的旧响应落地时代次不符即丢弃，且不得清掉新脏标。
- 带 `error` 或空模型的快照不被当作就绪目录写回，也不清脏标。
- 单槽目录成功落地后给 `pool` 标脏，下次打开跨引擎面板自动重取最新并集；`listInflightAntigravityCatalogTargets` 供失效推送后重拉被自取消的在途目标。
- `antigravitySlotModels` 支持按槽失效与全槽代次（`allSlots`），同槽重登 / 降级 / 移除后旧模型不会永久短路。

### 3.3 全局订阅与消费面

`src/renderer/src/store/chatStoreCatalogInit.ts` 全局订阅 `onAntigravityAccountsUpdated`（不再依赖设置页挂载），按账号池目录指纹（`cliMissing` / `activeSlot` / `configured` / 归一化健康态 / `email` / `tier` / `catalogModels`）判定变化：

- 同槽重登、Pro→Free 降级、退出登录、移除槽位时，同步清掉对应 `antigravitySlotModels[slot]`、`antigravityActiveSlotModels` 与绑定该槽会话的 `ui[sessionId].models.available` / `thinking`；
- 主进程权威作废字段 `invalidatedCatalogScopes` 即使出现在首帧或旧快照缺 `catalogModels` 时也能精准清理，不依赖启发式对比；
- 在途目录请求被权威失效打断时自动重拉（命中主进程缓存，秒回，不形成循环）；
- `antigravityCliPath` 变更由 `syncAntigravityCliPathChanged` 去重（`onSettingsChanged` 与 `saveSettings` 谁先到谁执行一次），避免双重作废互相取消。

对话内模型选择器、`Ctrl+M` 模型菜单、思考档选择器、`composerBarLayout` 宽度估算、`TurnStats` 展示名、手动切号菜单统一按当前会话绑定槽取数；跨引擎入口统一读池级总集。

## 4. 手机端：按槽位分桶与冷槽水合

- `src/main/remote/remoteCatalogFallbacks.ts` 把 Antigravity 的 `models` / `labels` / `thinking` 按 `antigravity#<slot>` / `antigravity#active` 分桶；`labels` 允许仅展示名跨槽兜底，`models.available` 与 `thinking` 绝不跨槽。
- 冷打开会话时按 `meta.antigravityAccountSlot` 水合对应单槽；**显式绑定槽不可用时绝不重定向到其他账号槽**，也不把其他槽目录写进原槽桶。
- 水合会缓存该槽目录中**全部模型**的思考档（不只当前模型），并通过 `pushRuntimeForScope` 补推同槽所有受观测会话；桌面端切槽 / 容灾换槽触发 `session.meta` 时，主机端异步水合新槽并补推 `session.runtime`，手机端同时监听 `antigravityAccountSlot` 变化重拉，避免选择器塌缩成单模型。
- 手机设置页按账号池目录指纹 + 权威作废修订号刷新 `engine.settingsCatalog`；普通 `/usage` 轮询的 `unknown → ready` 归一化不再触发全引擎重探风暴。

## 5. 新建会话按模型能力调度（与 `antigravityAutoSwitch` 解耦）

### 5.1 独立渠道开局选槽

`src/main/engine/session/sessionLifecycleOpsCoordinator.ts` 对以下新建 Antigravity 会话统一走「按模型能力 + 负载均衡」选槽，**不再受 `antigravityAutoSwitch` 限制**：

- 赛马角色（`raceId`）；
- XAgent 派生子会话（`derivedKind === 'xagent'`）；
- 无头自动任务（`CronService` 传 `scheduleAntigravitySlot: true`）。

规则：

- 同引擎 XAgent 父槽健康、支持目标模型与思考档、且用户关闭 `antigravityAutoSwitch` 时**严格继承父槽**，不触发均衡分槽；
- 父槽不可用 / 缺模型 / 缺思考档 / 目录冷态而池中存在目录实证槽时，按能力重新调度；
- `pickBalancedAntigravitySlot` 过滤 `isSlotModelUnavailable`（含 Pro 专属 Gemini 模型、`/usage` 明确缺通道）、冷却 / 耗尽 / 登录中 / 受限槽，并按「思考档明确支持 > 明确支持模型但需钳制 > 目录未探测」排序；
- 选中槽后二次校验模型能力，不把 Pro 专属模型钉死在冷 Free / Trial 槽；
- 号池存在 403/ToS 受限槽时**全池熔断**：禁止 `pickBalancedSlot` / `pickUsableSlot` 二次兜底跨槽绕过熔断。

### 5.2 未绑槽普通新建

`resolveSessionAccountSlot`（`src/main/providers/antigravity/accountPoolSnapshot.ts`）对未显式绑槽的启动路径按三态目录判定：

- 活跃槽明确支持（`yes`）→ 保留活跃槽；
- 活跃槽明确不支持（`no`）或额度/Pro 不足 → 按模型能力重调度；
- 活跃槽目录未探测（`unknown`）且池中存在其他健康隔离槽明确 `yes` → 优先调度到实证槽；若实证槽均在冷却 / 耗尽 / 登录中，保留健康活跃槽，不降级路由；
- 403 全池熔断时直接沿用活跃槽，不跨号绕过；
- 投机性选槽传 `recordLease: false`，不写无法撤销的 30s 匿名开局租约。

### 5.3 复用与换模型换绑

`rehomeAntigravitySlotForModel`（`src/main/engine/session/sessionRuntimeLifecycle.ts`）用于：

- XAgent `agent_retask` 复用旧子会话但目标模型已变化；
- 定时任务绑定已有 Antigravity 会话、同引擎切模型；
- 忙碌会话延后切模型出队前。

换绑全程走 `serializeHandover` + `runManualHandover`（`handovering` 态），先补种历史、复检槽位有效性，再原子提交 `antigravityAccountSlot` / `effort`，写盘失败回滚；关闭旧适配器保留队列与后台任务，不广播 `closed/destroyed`。403 全池熔断或当前槽已健康兼容时不做无意义换绑。

### 5.4 思考档钳制

`clampAntigravityEffort`（`src/shared/antigravity.ts`）沿档位阶梯取「不高于请求的最高支持档」，无更低候选时回落默认档或最低支持档。钳制点覆盖：

- 建会话开局选槽（目标槽不支持请求档位时自动降档）；
- `rehome` 换绑；
- 队列延后切模型出队；
- Cron / XAgent / 赛马 prompt 派发（传目标槽解析后的 `effort`，不再把原始越界档位直发）；
- 适配器 `applyEffort` 边界（收到不在支持列表的档位时钳制而非静默跳过）。

### 5.5 运行期自动切号边界

`antigravityAutoSwitch` 语义不变：仍只控制**已启动对话**在硬额度错误 + `/usage` 坐实后的自动切号；无头自动任务（`origin: 'cron'` / `unattendedAuto`）运行期仍禁止自动切号（契约 729）。本次只把「新建会话选槽」从该开关解耦，不放宽运行期切号判据。

## 6. 档位语义（Ultra / 付费 Pro / 试用 Pro）

- **模型可用性不按档位名判定**：先看实时 `/usage` 额度通道，再看实测 ACP `catalogModels`，再看运行期 `unavailableModels`，最后才用 `/usage` 分组模型清单与 tier 作冷启动弱兜底；实测目录里有的模型，无论档位名一律放行。
- **付费 Pro 与试用 Pro 不按名字区分**：二者官方 tier 均归一为 `pro`，由实测模型集合宽度（Best-Fit）自然分层 —— 模型面更窄的试用 Pro 优先承接基础模型，模型更全的付费 Pro 留给高阶模型。
- **Ultra 只作同模型集破平局**：`tierRank` 在模型数量完全一致时才参与排序，用于优先消耗 Ultra 更大额度；无 Ultra 账号时该分支无副作用，未来 Ultra 独占模型也会先由实测目录分流。
- **`free-trial` 变体归一为 Pro**：`classifyTierText` 先匹配 `pro + trial` 组合（兼容 `pro-tier-free-trial` / `free-trial-pro` 等），避免被 `free` 误判；实时 `/usage` 已证明 `hasPro === true` 时，滞后的 free tier 不得压过实时证据。

## 7. 边界与非目标

- **不后台唤醒未探测备用槽**：池级总集只合并已有缓存，避免同 IP 并发拉起多号触发风控。
- **不改运行期切号门槛**：`antigravityAutoSwitch` 默认值、硬额度 + `/usage` 双证据、Cron 禁切号均保持原样。
- **不改单账号平台**：Windows / macOS 共享系统凭据时仍收敛为单账号，池级总集退化为单槽目录。
- **历史会话保持原绑定槽**：只有新建会话、复用会话换模型、队列延后切模型才会按能力重路由；已有会话不会因本次改动被静默换号。
- **不新增账号池 UI**：设置页账号卡只增加目录刷新联动，不改变账号增删 / 登录交互。

## 8. 关键文件

- 共享判定：`src/shared/antigravity.ts`、`src/shared/antigravityPoolCache.ts`、`src/shared/ipc.ts`
- 主进程目录：`src/main/engine/plugins/antigravity.plugin.ts`、`src/main/engine/antigravity/antigravityCatalog.ts`、`antigravityCatalogProbe.ts`、`src/main/engine/engineCatalogFacade.ts`、`src/main/index.ts`
- 账号池与调度：`src/main/providers/antigravity/accountPool.ts`、`accountPoolSnapshot.ts`、`accountFailover.ts`、`accountCapabilityRank.ts`、`src/main/engine/antigravity/antigravityRecovery.ts`、`antigravitySessionRecovery.ts`
- 会话生命周期：`src/main/engine/session/sessionLifecycleOpsCoordinator.ts`、`sessionRuntimeLifecycle.ts`、`sessionSwitchCoordinator.ts`、`sessionQueueCoordinator.ts`、`sessionSubagentCoordinator.ts`、`sessionEventRouter.ts`、`worktreeBranchOut.ts`、`src/main/engine/SessionManager.ts`
- 跨渠道：`src/main/cron/CronService.ts`、`cronRunSupport.ts`、`src/main/xagent/ChildRunner.ts`、`sessionPortImpl.ts`、`src/main/race/RaceManager.ts`、`RaceOrchestrator.ts`、`raceJudgingSupport.ts`
- 双端投影：`src/main/remote/antigravityAccounts.ts`、`remoteCatalogFallbacks.ts`、`remoteService.ts`、`rpcSessionRoutes.ts`、`rpcSessionReadHandlers.ts`、`rpcSessionControlHandlers.ts`、`remoteProjectionHelpers.ts`、`mobile/src/pages/SettingsPage.tsx`、`mobile/src/pages/session/useSessionMessages.ts`
- 桌面渲染：`src/renderer/src/store/antigravityCatalogLoader.ts`、`chatStoreCatalogInit.ts`、`chatStore.ts`、`chatStoreTypes.ts`、`modelContextWindow.ts`、`sessionSettingController.ts`、`src/renderer/src/components/composer/useModelPicker.ts`、`useComposerMenusAndHotkeys.ts`、`EffortPicker.tsx`、`AntigravityAccountMenu.tsx`、`composerBarLayout.ts`、`SettingsAntigravity.tsx`、`ScheduledView.tsx`、`stream/leaves/TurnStats.tsx`

## 9. 验证

- **类型检查**：`npm run typecheck:node`、`npm run typecheck:mobile`、`npm run typecheck:tests`、`tsc --noEmit -p tsconfig.web.json` 全部通过。
- **静态门禁**：`hooks-guard`、`airspace-guard`、`check-reuse`、`split-i18n --selftest`、`ui-guard`、`arch-budget-guard`、`agents-md check`、`notes-guard`、`check-deps`、`check-engine-literals`、`contract-verify`、`test-policy-guard`、`xagent-boundary-guard`、`rpc-wire-parity-guard`、`engine-lifecycle-bypass-guard`、`arch-hub-guard`、`baseline-ratchet-guard`、`shell-spawn-guard`、`usage-timing-guard`、`session-setting-write-guard` 全部通过。
- **Lint**：本轮改动的生产文件 `oxlint --type-aware` **0 warning / 0 error**。
- **定向单测**（按契约 417 **未跑全量**）：26 个 Antigravity / 会话 / 远端 / 双端定向套件 **26 文件 / 474 例全绿**；最后一笔边界修复后重跑受影响的 5 个套件 **5 文件 / 67 例全绿**。覆盖池级合并去重与 CLI 版本准入、单槽不可用不重定向、桌面三桶隔离与代次失效、手机端双槽交替冷恢复、403 全池熔断、开局按模型能力选槽、`rehome` 换绑、思考档钳制、同槽降级清理等回归锚点。
- **审核闭环**：共 5 轮双路独立只读对抗复审；前几轮命中的 P0 / P1 全部回改并补回归，最后两轮分别只剩 6 项、2 项 P2 级边界问题，均已修净并复跑受影响套件。
- **改动边界**：`scope-guard` 确认本对话改动 **0 越界**；同工作树中其他并行会话的在途改动未触碰、未回退。

## 10. 待用户实测

1. **总集 vs 单槽隔离**：配置 1 个 Free 槽（设为默认）+ 1 个已探测过目录的 Pro 槽，关闭 `antigravityAutoSwitch`；打开绑在 Free 槽的对话，模型选择器与 `Ctrl+M` / 思考档只显示 Free 槽模型；再打开 XAgent / 赛马 / 自动任务 / 设置页默认模型，应看到两槽并集（含 Pro 模型）。
2. **总集选型后开局调度**：保持默认 Free 槽，从上述总集选仅 Pro 槽支持的模型，发起 XAgent 子代理 / 赛马角色 / 无头定时任务，应直接绑定并运行在 Pro 槽；请求的思考档高于目标槽上限时自动降档而非报错。
3. **已有对话运行期不误切**：关闭 `antigravityAutoSwitch` 时，已启动对话额度耗尽仍不自动切号；无头定时任务运行期也不自动切号。
4. **同槽降级 / 重登不复活旧模型**：Pro 槽会话运行一轮后在同槽重登 Free 账号或触发 Pro→Free 降级，桌面与手机端该会话模型列表、思考档应立即收敛为 Free 槽目录，随后切换模型不再出现旧 Pro 模型。
5. **CLI 路径 / 升级刷新**：修改「设置 → Antigravity → CLI 路径」或执行 CLI 升级后，桌面设置页、账号卡与手机端设置页应即时刷新目录，不卡在空列表。
6. **手机端双槽冷恢复**：手机端连续冷打开绑在 Pro 槽与 Free 槽的两个会话，各自模型与思考档严格对应绑定槽，互不污染；桌面端把手机端正在看的会话切到另一槽时，手机端选择器应刷新为新槽完整列表而非塌缩。
