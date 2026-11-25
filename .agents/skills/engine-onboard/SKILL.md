---
name: engine-onboard
command: engine-onboard
description: 仅斜线命令触发（禁止 AI 自动触发）。把一个新引擎接进 CyberSlots 并做到与既有引擎功能对齐（细到子代理的任务卡/过程流/结果），且不重犯已踩过的坑。【核心红线：能用共享件的一律不许手写第二遍；漏登记 / 假豁免 / 缺坑位回归锚点一律不许收尾；严禁 as any / @ts-ignore 绕过 Record<EngineId,…> 强制；严禁为让门禁变绿而改矩阵豁免理由或堆锚点充数】
---

# 引擎接入（New Engine Onboarding）

把新引擎接到与既有引擎**对齐**的功能覆盖上，一次到位不返工。

判据不是「能跑一轮」，而是：`npm run typecheck` 绿 + `npm run test:full` 全绿（或受控入口 `npm run check:ci:behavior`）+
`node test/…` 门禁零硬违例 + 子代理三件套（任务卡 / 过程流 / 结果）在双端可见（或已登记缺席）。

## 何时使用

用户要把一个新 CLI / 协议引擎接进本仓库；或既有引擎升级后要做覆盖面对齐复核。
不适用：修单个引擎的 bug（走 workflow / impl-review）、只加一个模型（改模型目录表即可）。

## 核心红线（违反即回退，不许「先这样后面再补」）

1. **禁静默吞错与裸判退化**：协议字段名写错、方法被拒、解析失败或出现未知帧，一律经 `PureWireDecoder` 产出 `ProtocolIssue`（`protocolIssue.ts` → `compatAudit.record(...)` + 非阻塞告警）
   并在用户侧显式报错；**绝不许 `return` 空值伪装成「引擎不支持」**。
   这条历史上把「协议写错」藏了 5 个月（omp 思考档）与 2 个月（codex 思考档）。
2. **禁后台账本只增不减**：任何 in-flight / pending 账本必须有**终态减记路径**与超时上界，
   严禁「只能靠重启清账」。**只向「少计」方向容错，绝不向「多计卡死」方向容错**——
   这条踩出过两起死锁（codex 赛马初审、omp 台账挂整夜）。
3. **禁把会话累计 usage 当回合值**：累计量必须差分，且 cache 语义按「含 / 单列」双向容错。
4. **禁只吃一条到达路径**：请求-响应与事件通知两条路径都要吃，特别是 turn id 尚未就绪的空窗期。
5. **禁无节流无上限的增量文本**：过程流必须「节流 + 单条上限 + **尾沿现场读当前值**」，
   直接按 delta 拼接下发就是 O(n²)。
6. **禁显式 `undefined` 擦键**：`content` 是浅合并（`{...prev, ...next}`），
   子字段必须**有值才建键**；三个有保活补丁的键（`taskPrompt`/`subagent`/`progress`）除外。
7. **禁虚拟路径入台账**：`agent://` `pr://` `local://` `xd://` `conflict://` 必须过滤。
8. **禁发空内容**：空 text 块会被上游拒且污染会话历史；发送前必须拦（注意各家方向相反）。
9. **禁把致命失败当正文**：引擎可能把致命错当普通文本吐回并正常 `end_turn`，必须尾部特征改判。
10. **禁绕过平台层**：树杀、系统 Node 探测、npm 多根择优一律复用 `killTree` / `systemNode` / `npmGlobal`，不得手搓。
11. **禁重复实现**：`toolCard` / `editCounts` / `shellCommand` / `turnWatchdog` / `compatAudit` /
    `subagentTranscript` / **`turnUsage` / `backgroundLedger` / `subagentStream` / `cliVersionProbe`** 等共享件
    已覆盖的能力，**适配器里不许再写第二遍**；也不要新增手写引擎数组
    （用 `Record<EngineId, …>` 或 `satisfies` 让编译器兜住）。
    **门禁会拦**：`test/engineParity.guard.ts` 的 `DENY_RULES` 已覆盖 **17** 条
    （虚拟路径正则 / `chars÷1.7` 估算 / `cached > input` 嗅探 / 本地用量算术 /
    裸计数账本 / 本地 `emitBackgroundStatus` / 转录下标记账 / 本地转录节流器 /
    **手写版本探测状态机** / **转录上限同值重声明** / **显示层窗口/阈值数字重写** /
    **本地 `buildToolCard` / `shellCommandTitle` / `TurnWatchdog` / `captureTaskPrompt` /
    `answeredLabel` / `toolResultBody` 定义**）。
    新引擎**不许**把这些形态带回来 —— 命中即门禁红。
12. **禁假绿**：不许为让门禁过而把矩阵格子改 `waived`、写弱理由、或把锚点堆在文件头充数。
    **「绿」的三种假象（都实测过，看到就先怀疑）**：
    ① 根目录 `npx tsc --noEmit` 编译 **0 个文件**（solution 形态 tsconfig）—— 类型检查只认 `npm run typecheck`；
    ② **夹具/stub 不覆盖新字段** —— 给共享件加了字段，而测试 stub 里没有它，那么「漏接线」
       在测试里永远不报错（实测：`checkpointRow` 三个调用点漏一个，disposeAll 用例的 stub 快照
       不带新字段，全绿）；**加字段的第一件事是 grep 所有构造该字段的 stub/夹具并补上**；
    ③ **探针脚本构建失败但没人跑** —— 适配器新增 `@shared/*` import 后，写死 alias 的老探针
       直接构建不过（实测 `probe-claude-adapter.mjs` 就这样烂了很久）。探针依赖按前缀解析，
       且**收尾时复跑一次**。
13. **禁漏出口**：共享件的一条语义往往有**多个出口**（快照 / 结算 / 退出冲账 / 同步 / 异步 /
    按段计费…）。改语义或加字段时，先 grep 出**全部构造点与消费点**列成清单逐个勾掉，
    **只改「主路径」必留出口**。实测两起：`byModel` 的 `checkpointRow` 三个调用点漏一个
    （退出冲账把 sweep 已落盘的带分账行**整行覆盖**掉）；单回合费用出口没走残差规则
    （气泡漏计主线程那段，子代理模型未命中费率时整条气泡都不显示）。
14. **禁改上游依赖源码给自己补接口**：引擎是**外部依赖**（独立仓 / 独立发布，如 dsh）时，
    只准用它的**官方接口**；官方没给的注入面 / 字段 / Remote，**不许改它的源码**去加。
    判 `unsupported` 前先把缺口分两类：① **能力缺失**（机制上不可能，只能等上游提供官方
    接口）；② **我们没接**（可达，但需官方接口做集成）—— 后者要么用官方接口实现，要么
    显式登记「待上游」并写清归属，**绝不许改上游源码绕过**。实测：dsh 引擎的 MCP 就是
    这么踩的 —— 本地有 dsh 源码树（开发形态），误当「可改」，给它的 web `session/create`
    加了非官方的 `mcpServers` 字段来注入 browser/computer MCP。dsh 是 cyberslots 的**上游
    依赖**，不是同仓代码；改它 = 私自 fork，上游一升级即冲突 / 失效。官方接口（ACP 的
    `newSession.mcpServers` / profile 全局 `mcp-client`）对 cyberslots 的 web 通道都用不上
   → 正解是保持 `unsupported` + 等上游给 web 通道加官方面（**本地有源码树 ≠ 可以改它**）。
15. **禁旁路生命周期/纯解码契约/测试私有缝**：入站帧必须经方言目录（`defineDialectCatalog`）全分类，方言目录外禁 `asRecord`/`isRecord`/`JSON.parse` 解析 raw wire；引擎策略差异声明在 `<id>.plugin.ts` 的 `protocolProfile: ProtocolProfile`（K1–K8 语义内核零引擎字面量分支）；工具、交互、引导与回合生命周期走 `EngineSessionPipeline`（统一装配 `TurnLifecycleKernel` + K1–K8 纯语义内核，禁止散落直建 `QuestionKernelController` / `SteerKernelController` 或裸拼 `{ type: 'steer.confirmed' }`，解码统一经 `pipeline.applyDecodeResult`；交互取消哨兵唯一引用 `@shared/interactionPolicy` 的 `CANCELLED_INTERACTION_OPTION_ID`，引导策略唯一引用 `@shared/steerPolicy`；`npm run engine:lifecycle:guard` 14 项守卫，新核驱引擎要求零存量旁路）；Wire 解码实现 `PureWireDecoder<TRaw, TCtx> -> { intents, issues }`（`src/main/engine/ir/decoderContract.ts`）；单测复用 `test/helpers/engineCompatibility/adapterTestSeams.ts`（零 `as unknown as` / `as any` / `as never` / `@ts-ignore` / `["private"]` 绕过，`npm run engine:compat:guard`）。
## 提取 / 收敛纪律（把「各写一遍」收敛成共享件时用）

**差异三分类**（迁移前逐字段摊平，见 `references/06` 的现状快照）：

| 差异性质 | 处置 | 例（2026-09-21 收敛 CLI 版本探测时） |
|---|---|---|
| **协议知识**（跑哪条命令 / 超时 / stdout 格式 / 引擎自己的 env 表 / 源码树捷径） | **参数化注入**，留在适配器 | 超时 claude 10s、omp·dsh 8s、opencode 5s；`claudeSpawnEnv`；dsh 读 package.json |
| **真缺陷**（同一件事各写对又写错） | **顺手修掉**，写清理由 + 补测试 | omp/opencode 改 CLI 路径不作废缓存；三家异步去重不带输入键（会把 A 的结果回给问 B 的人） |
| **刻意分叉**（产品/协议上就该不同） | **登记**（矩阵 `waived` + 机制理由，或 `ProtocolProfile` / 代码注释） | 早期标量账本阶段 omp 独立，现由 `ProtocolProfile.background`（`keyed` / `exemptTaskKinds` / `perJobCeilingMs`）数据化表达分叉；已退役引擎不保留副本 |

**禁止沉默统一**：等价性靠「**既有测试一行不改全绿**」证明；把某家的超时/语义顺手"统一"掉，
这份证明就没了。

**提取状态机的额外要求**：先把**输入键**显式化（`cacheKey` 这类），并确认
**缓存写入 / in-flight 去重 / 作废判断三处用的是同一个键** —— 只做两处的那个版本
会在「先发的慢探测 + 后发换了入参」时把别人的结果写进当前键的缓存（实测踩到过）。

**加/改门禁规则（deny）的 SOP**：① 判据取**绕不开的状态变量**（`PROBE_FAIL_TTL`/`cachedVersion`
这类），**别取函数名** —— 迁移后的薄包装会保留原名，用函数名当判据会把自己的合法接线判成违例
（第一次自检就这么炸的）；② 同时写正例（引用共享件 / 调用共享件 / 引用常量）与变体形样本；
③ **放一个临时违例文件确认门禁真会红**，验完删掉。
**R1 与 deny 的分工**：`check-reuse.mjs` 的 R1 只认 `function` / 箭头 const / `class`
（**数值常量与状态变量抓不住**），所以「跨端纯函数与主进程基础设施」进 R1、
「适配器侧常量与状态机」进 deny；冻结引擎的存量副本登记进规则的 `allowedFiles` 并写明冻结令依据。
（R1 注释里还记着已知待收敛项 —— 如 engine 侧 `withTimeout` / `findFreePort` 各 2 份，
收敛到 `util/async`、`util/net` 后再入名单。）

**不提取的理由必须可对账**：凡写「各家口径互不相同，故留给适配器」这类注释，必须配
grep 证据与日期。实测一句错注释（声称转录上限各家不同，实际四家值完全一致）把一次零风险
收敛挡了整整一轮 —— **错注释会变成护身符**。

## 怎么跑（每阶段开始与结束都跑这三条）

```bash
npx vitest run test/engineParity.test.ts                         # 门禁：矩阵 × 源码逐面核对（硬违例必须为 0）
npm run typecheck                                                # node + web + mobile + tests 全套配置（含 AST 守卫）
npm run test:full                                                # 全量（含 mobile；日常改用 npx vitest run <file> 定向）
npm run engine:compat:guard                                      # 测试私有旁路零新增守卫
npm run engine:lifecycle:guard                                   # 生命周期/工具卡/IR/K6/K8 14 项旁路守卫
npm run engine:onboard:inventory                                 # 引擎注册面棘轮盘点
node scripts/engine-scenario-coverage.mjs --check --fail-on-drift # 场景覆盖矩阵防漂移
npm run scope:check                                              # 改动面边界（需先 --init 声明 allowed）
```

逐面看某个引擎对齐到哪了（新引擎接入时的填空视图）：

```bash
node .agents/skills/engine-onboard/parity-report.mjs                # 总览 + 硬违例 / 弱提示
node .agents/skills/engine-onboard/parity-report.mjs --engine dsh   # 单引擎逐面表态（先能力面三态，再注册/兜底 33 面）
node .agents/skills/engine-onboard/reuse-audit.mjs                  # 复用审计：同一符号在 ≥3 家各写一遍
```

复用审计把「还有哪些可以提取」从主观变成可枚举（2026-09-21 用它一次列出 5 处：
版本探测 ×5、错误分类 ×4、转录上限 ×4、工具词表 ×4、`num/str` ×4-5，并据此判定
两条**值得做**、两条**按设计不做**）。扫出来的差异按上面「差异三分类」处置。

本 skill 不内嵌扫描实现 —— 门禁在 `test/engineParity.matrix.ts`（矩阵，单一真源）与
`test/engineParity.guard.ts`（抽取器 + 规则）。**开工前先读矩阵**：它是「这个引擎在所有
待登记面上分别怎么处理」的权威清单，也是你接入时要逐格填的表。

## 执行流程（分阶段，每阶段结束都是可用状态）

| 阶段 | 结束时可用 | 必须产出 | 必须过的门 | 可并行子代理 |
|---|---|---|---|---|
| **P0 侦察** | 拿到协议事实，不写生产代码 | 协议探针（帧样本 / 能力清单 / **缺席面清单**） | **凡「引擎报了什么 / 含不含谁 / 数字是什么口径」的判断都要原始帧**（不止缺席面）：读代码与看历史落盘都会推错 —— 实测 `result.usage` 被推断为「回合累计（应含子代理）」，真机帧证明**只含主线程**；子代理卡上的 `totalTokens` 是**上下文大小**不是消费量（实测 13436 vs 真实消耗 38646）。探针输出末尾给**判定行**（假设 A / 假设 B / INCONCLUSIVE + 差额），别只堆帧让人自己看 | ✅ 每通道一个 |
| **P1 协议与方言层** | 能起进程、发一轮、收一轮 | `node scripts/gen-engine-template.mjs <Name>` 起骨架 + 建 `dialect` 目录（`defineDialectCatalog`）+ `<id>WireDecoder.ts`（`PureWireDecoder`）+ `<X>Adapter.ts`（可选能力按契约 486 实现独立 Facet 接口，禁平铺回 `EngineAdapter` 主接口）+ `resolve<X>.ts` + 零旁路单测（`adapterTestSeams.ts`） | 8 个必需方法全实现；`start/prompt/cancel/dispose` 单测绿；`npm run engine:lifecycle:guard`（新核驱引擎零旁路）与 `npm run engine:compat:guard` 绿 | ❌ 独占 |
| **P2a 能力面表态** | 能力面**三态穷举**（先于注册层：能力面是注册层的语义前提） | `src/shared/engines/<id>.manifest.ts`（纯 `import type`）+ `src/shared/engineCapabilities.ts` 的 `ENGINE_CAPABILITIES` **逐面三态表态**（native + 锚点 / emulated + via+负锚点+路径锚点 / unsupported + 机制理由 + 双端 UI 收敛）；命令型项**真实现**（严禁 no-op / 静默 return） | `npm run typecheck` 绿（漏一项即 `Record` / `ENGINE_MANIFESTS` 穷举红）+ `npx vitest run test/engineCapabilities.test.ts` 绿（声明↔实况 + 锚点存在性） | ❌ 独占（单文件集中） |
| **P2b 注册与策略层** | 引擎在选择器/设置页可见、可开会话 | `src/main/engine/plugins/<id>.plugin.ts`（`ENGINE_PLUGINS`，含必填 `protocolProfile: ProtocolProfile` 声明 K1–K8 策略含 `steer: SteerKernelProfile` 与 `background.scenarioLifecycle`，同步登记 `scripts/engine-recorders/constants.mjs`）+ 补齐 `ENGINE_PROCESS_OWNERSHIP` / `ENGINE_TURN_SETTLE_QUIET_MS` 等 `Record<EngineId,…>` 表 + 矩阵 **33 面**（30 既有注册与兜底项 + `capability.matrix` / `capability.consumed` + `registry.turnSettleQuietMs`）**逐格填值**（`registered` / `waived`+理由）；能读取 `EngineManifest` 的一律走 manifest，严禁新增 UI 硬编码引擎字面量 | `npm run typecheck` 绿 + `check-engine-literals` 为 0 + 门禁无硬违例（零静默漏配） | ⚠️ 仅填格子可并行 |
| **P3 事件、内核与兜底层** | 事件投影正确，UI 不再显示别家语义 | `EngineStreamEvent` 映射（契约 487 三层所有权：共 51 种事件，适配器只发引擎流事件与归属自己的产品特性事件，经 `EngineSessionPipeline` + K1–K8 纯语义内核与 `TurnLifecycleKernel` 收敛；`ackMode === 'confirmable'` 必接 `pipeline.steer.*`；多自发回合分槽、退出/销毁传 `emitIdle:false` 防覆盖终态）；**所有 fallback 项显式表态**（走默认也必须说明） | 门禁 `FACE_UNREGISTERED` / `WAIVER_STALE` 为 0；`engine:lifecycle:guard` 绿 | ✅ 事件层 / 兜底层可拆 |
| **P4 子代理层** | 任务卡 / 过程流 / 结果三件套正确 | 见 `references/03-subagent.md`：任务书捕获、过程流治理、结果落点、`receipt` vs `background` 二分、K7 `SubagentCardKernel` 出生回合 `turnId` 锁定与契约 442 `toolPresentationOf` 判据；**字段级保真逐格表态**（`SUBAGENT_CARD_FIELDS`，9 字段 × 8 引擎，见 `@shared/engineCapabilities`） | 三件套在桌面端验过；缺席项在矩阵写 `waived` + 机制理由；字段级 native 格在 `test/conformance/capability.subagentCard.test.ts` 跑通 | ✅ 任务卡 / 过程流 / 结果 三路 |
| **P5 双端 UI** | 移动端与桌面一致 | 卡片字段、i18n 双键、引擎名与能力统一消费 `EngineManifest` / `ENGINE_LABELS` 单一真源 | 移动端不新增手写引擎名表与引擎分支字面量；`npm run build:mobile` 绿 | ✅ 桌面 / 移动 |
| **P6 契约锚点与全链回归** | 老坑不会重演 | 见 `references/04-pitfalls.md` 的坑位清单，逐条在**该引擎测试目录内**写紧贴用例的锚点注释；**能力面锚点集中登记在 `test/conformance/capability.anchors.test.ts`**（descriptor 的 `anchor` 指向它，门禁按「文件 + 用例标题」字面量核对）；**唯一例外**：子代理卡字段（`subagentCardFields` 与 `SUBAGENT_CARD_FIELDS`）的锚点在 `test/conformance/capability.subagentCard.test.ts`（该项按字段横切 + 按引擎纵切两条线，集中登记会让该文件职责混杂）；另接入 `test/snapshot/productionComposition.smoke.test.ts`、`test/snapshot/journey.test.ts`（复合阶段回归）与 `test/snapshot/projectionParity.test.ts`（三端同构），回放断言只钉语义不变量（契约 598） | 门禁锚点检查命中且未被 skip（`NATIVE_ANCHOR_MISSING` / `EMULATED_ANCHOR_MISSING` 为 0）；`engine-contract-binding`、`productionComposition.smoke`、`journey` 与 `projectionParity` 绿 | ✅ 按坑位分派 |
| **P7 收尾** | 全量强制、可提交 | 按需补文档（若用户要求）；scope 声明完整 | `typecheck` + `test` + 门禁全绿（含 `engine:compat:guard` / `engine:lifecycle:guard` / `engine:onboard:inventory` / `engine-scenario-coverage`）；**无新 `legacy` 格子** | ❌ |

**阶段可截断**：P2 结束即「能用」（引擎可见、可开会话、无静默漏配）；
P3 结束即「好用」；P4/P5 是「对齐」；P6 是「不返工」。

## 子代理派发策略

- **可以并行**：P0 探针、P3 事件层/兜底层、P4 三路子代理面、P5 双端、P6 逐坑位。
- **必须串行独占**（多方共编必冲突，且违反本仓库「共编文件整体提交」约定）：
  `src/main/engine/SessionManager.ts`、`src/shared/types.ts`、
  `src/renderer/src/store/chatStore.ts`、i18n 词典、`test/engineParity.matrix.ts`。
- 派发时必须向子代理声明：**独占文件**、**禁改文件**、**本阶段门命令**；
  子代理收尾必须回报门命令的**原始输出**，不许转述「已对齐」。

## 收尾自检清单

- [ ] 门禁无硬违例（`npx vitest run test/engineParity.test.ts` 绿）
- [ ] `npm run typecheck` 绿（含 node + web；无 `as any` / `@ts-ignore` 绕过引擎矩阵）
- [ ] `npm run test:full` 绿（受控全量；不要直接 `npm test`；注意本机 `resolveClaude.test.ts` 有已知环境性失败，需定点复跑归因）
- [ ] `npm run build:mobile` 绿（移动端有独立 tsconfig，不在根 typecheck 覆盖内）
- [ ] **能力面三态表逐面表态**（`ENGINE_CAPABILITIES`）：native 有可执行锚点、emulated 三件套齐备、unsupported 有机制理由 + 双端 UI 收敛；**命令型面无 no-op / 静默 return**（`SILENT_STUB` 门禁为 0）
- [ ] **能力面行为 conformance**：本引擎声明 `native` 的六个先行面（用量口径 / 后台账本 / 压缩 / 提问表单 / 思考档 / 计划文档）在 `test/conformance/` 里跑通同一 fixture；`emulated` 跑通降级路径；`unsupported` 过负锚点
- [ ] **子代理卡字段级表态**（`SUBAGENT_CARD_FIELDS`）：9 字段逐格三态（native 有锚点 / unsupported 有机制理由 + UI 收敛）；**如实断言「不产」**（`test/conformance/capability.subagentCard.test.ts`）—— 字段的「不产」多为合法态（`statsMissing` / `bgTracking` 缺省即 live），但必须**写死在表里**，防下个接入者把「协议写错」伪装成「引擎不支持」
- [ ] **假引擎演练复核**：`npx vitest run test/engineCapabilities.typecheck.test.ts` 绿（证明「新增引擎/新增面必须逐面表态」这条强制仍生效）
- [ ] 矩阵 33 面逐格有值；每个 `waived` 都有**机制级**理由；**本引擎没有 `legacy` 格子**（已机制化：不在 `LEGACY_BASELINE_ENGINES` 基线名单里的引擎出现 legacy 格 = 硬违例 `LEGACY_NOT_FOR_NEW_ENGINE`）
- [ ] P6 坑位锚点在该引擎测试目录内命中，且紧贴真实用例（未被 skip）
- [ ] 无新增手写引擎数组；无重复实现共享件已覆盖的能力
- [ ] **改共享语义/加字段时已做出口清点**：所有构造点（grep 得出）与所有消费点（快照 / 结算 / 退出冲账 / 同步 / 异步 / 按段计费）逐个接过新字段
- [ ] **新字段的 stub/夹具已补**（否则漏接线在测试里永远绿）
- [ ] **探针脚本收尾复跑过一次**（不是只写不跑）
- [ ] 子代理三件套在双端验过（或矩阵 `waived` + 证据）
- [ ] 15 条核心红线逐条自查，无一条「先欠着」
- [ ] `src/shared/engines/<id>.manifest.ts` 与 `src/main/engine/plugins/<id>.plugin.ts`（含 `protocolProfile` 与 `background.scenarioLifecycle`）已接入并与 `scripts/engine-recorders/constants.mjs` 1:1 对齐；通过 `npm run engine:onboard:inventory`、`npm run engine:compat:guard`、`npm run engine:lifecycle:guard`（新核驱引擎零旁路）与 `node scripts/engine-scenario-coverage.mjs --check --fail-on-drift`
- [ ] `test/snapshot/productionComposition.smoke.test.ts`、`test/snapshot/journey.test.ts` 与 `test/snapshot/projectionParity.test.ts` 已覆盖新引擎与三端同构校验
- [ ] `npm run scope:check` 绿

## 相关分册

| 文件 | 内容 |
|---|---|
| `references/01-registries.md` | 待登记面清单与「有无编译期强制」 |
| `references/02-contract.md` | `EngineAdapter` 与 Facets + `EngineEvent` 三层所有权 + 降级矩阵 |
| `references/03-subagent.md` | 子代理三件套逐字段要求（任务卡 / 过程流 / 结果） |
| `references/04-pitfalls.md` | 15 类元坑 + 逐引擎坑索引（含 file:line 证据） |
| `references/05-ui-parity.md` | 双端卡片字段要求 + 静默兜底点 + engineId 硬编码白名单 |
| `references/06-current-status-semantics.md` | 2026-09 提取前置历史快照（S1–S5 提取物现已演进为 `src/main/engine/ir/` K1–K8 内核 + `ProtocolProfile`，仅作设计考古） |

## 已提取的共享件（新引擎接入时**直接用**，不要重写）

| 模块 | 覆盖什么 | 谁在用 |
|---|---|---|
| `src/main/engine/toolCard.ts` | 工具卡构造（标题清洗策略 / 有值才建键 / 补算 +N−N / 虚拟路径过滤 / 空 id 守卫 / 终态防回退） | 全 8 引擎 + `ir` 内核 |
| `src/main/engine/turnUsage.ts` | 三桶 → 总上行、缓存语义归一（**幂等**，但对加法不成立）、分回合独立账槽 `openTurn(turnId)`/`finishTurn(turnId)`/`takeBackground()`、`totalTokens` 重算、`chars÷1.7`、`snapshot ≡ finish` 同源（K3 `usageKernel` 数学核心） | 全 8 引擎 |
| `src/main/engine/backgroundLedger.ts` | 后台任务账本（v2 —— 由 K1 `ir/backgroundKernel.ts` 纯归约器驱动；键控/豁免 kind/per-job 上限/pending TTL/tombstone 全部由 `BackgroundKernelProfile` 声明） | 全 8 引擎 |
| `src/main/engine/subagentStream.ts` | 子代理过程流组装（续写游标 / 环形窗口 / 尾沿现场读值 / 结构事件先冲刷 / 进度行 / 按 id 修补） | `claude` / `codex` / `kimi` / `opencode` / `omp` / `dsh` / `antigravity`（仅 `pi` 无子代理） |
| `src/shared/virtualPath.ts` | 虚拟命名空间路径判据 | 适配器 / SessionManager / changeTracker / 渲染层 |
| `src/shared/usageSummary.ts` | 读时归一（存量行安全网）+ **渲染层/移动端可用的** `normalizeInputTokens` | 统计聚合 / 移动端 |
| `src/main/engine/cliVersionProbe.ts` | CLI 版本探测状态机（缓存 / 失败 TTL / **输入与二进制 stat 指纹作废** / **同键 in-flight 去重** / `peek` 只读） | `claude` / `omp` / `opencode` / `dsh` / `pi` / `antigravity` |
| `src/main/engine/ir/index.ts` | 证据-内核全链：`dialectCatalog`（入站帧全分类）、`decoderContract`（`PureWireDecoder`）、`protocolIssue`（分级审计）、`protocolProfile`（含 `SteerKernelProfile` 与 `versionOverrides`）、`EngineSessionPipeline`（唯一解码与内核装配入口）、`TurnLifecycleKernel` 与 K1–K8 纯语义内核（`backgroundKernel` / `turnSettlementKernel` 多自发槽与 `emitIdle` 抑制 / `usageKernel` / `compactionKernel` / `retryKernel` / `questionKernel` / `subagentCardKernel` 出生回合 `turnId` 锁定 / `steerKernel` 在途引导台账、幂等确认与撤回竞态） | 全 8 引擎 |
| `src/shared/steerPolicy.ts` | 跨端零依赖引导生命周期纯策略层（已入 `check-reuse` R1/R2）：回合末取消/交接（`decideSteerOnTurnEnd`）、自动派发挂起、被引导命令结算门控、回显落位（`decideSteerEchoPlacement`）、边界 owner 认领与消息形态异常巡检 | K8 内核 / SessionManager 引导协调器 / 回放与测试 |
| `src/shared/interactionPolicy.ts` | 跨端零依赖交互（审批/提问）生命周期纯策略层（已入 `check-reuse` R1 与 G6 规则 11）：唯一取消哨兵 `CANCELLED_INTERACTION_OPTION_ID`（`'__cancelled__'`）、`background`/`blocking`/`persistence` 二维存活判据（`survivesTurnEnd` / `reopen` / `isOpenInteraction`） | K6 内核 / SessionManager / 折叠层 / 远端审批投影 / 双端 UI |
| `src/shared/engines/*.manifest.ts` + `src/main/engine/plugins/*.plugin.ts` | 引擎静态元数据 Manifest 与主进程插件装配注册表（含 `protocolProfile`，取代零散字面量分支） | 全 8 引擎 |
| `src/main/usage/effectiveUsageCore.ts` | 四出口（`ownUsageCost` / `snapshotSessionUsage` / `turnUsageCosts` / `usageStats`）用量行归一、模型分账/计价与跨源去重唯一真源 | 用量/统计全出口 |
| `src/main/engine/session/backgroundLivenessReconciler.ts` | 按 `ENGINE_PROCESS_OWNERSHIP`（`local-child` / `shared-server`）执行进程退出与周期性孤儿后台任务核销（不依赖手写引擎分支） | SessionManager 后台对账 |
| `src/shared/subagentTranscript.ts` | 子代理转录文本口径：`truncateMiddle`（头+…+尾）、正文 8KB 上限、**工具入参与输出上限（2000 / 4000）**、任务书捕获（`captureTaskPrompt`）与冗余回执判据（`isReceiptRowRedundant`） | 适配器 / 远端投影 / SessionManager / 双端 UI |
| `src/main/engine/turnRetry.ts` | 回合错误分类与可重试判定（**声明位 `error.code` / `error.transient` 与结构化瞬时码白名单优先于文本嗅探**） | SessionManager 唯一入口 |

配套强制：`test/engineParity.guard.ts` 的 `DENY_RULES`（**17** 条，见红线 11）+ `test/engineParity.test.ts` 的自检（注入合成样本断言 17 条规则真会拦、正例零误报）+ `scripts/check-reuse.mjs` 的 R1（跨端/基础设施唯一真源）与 R3（移动端投影 parity）+ `test/skillDocCounts.test.ts`（**本册与 references 的活计数对账**：门禁条数 / 红线数 / 元坑数 / 矩阵面数 / 转录上限 —— 改规则或加面时它会替你发现文档里的旧数字；**只对账「数字与清单长度」**，删条目/改结论不在其覆盖内）。
