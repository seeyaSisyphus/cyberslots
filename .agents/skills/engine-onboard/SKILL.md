---
name: engine-onboard
command: engine-onboard
description: 仅斜线命令触发（禁止 AI 自动触发）。把一个新引擎接进 CyberSlots 并做到与既有引擎功能对齐（细到子代理的任务卡/过程流/结果），且不重犯已踩过的坑。【核心红线：能用共享件的一律不许手写第二遍；漏登记 / 假豁免 / 缺坑位回归锚点一律不许收尾；严禁 as any / @ts-ignore 绕过 Record<EngineId,…> 强制；严禁为让门禁变绿而改矩阵豁免理由或堆锚点充数】
---

# 引擎接入（New Engine Onboarding）

把新引擎接到与既有引擎**对齐**的功能覆盖上，一次到位不返工。

判据不是「能跑一轮」，而是：`npm run typecheck` 绿 + `npm test` 全绿 +
`node test/…` 门禁零硬违例 + 子代理三件套（任务卡 / 过程流 / 结果）在双端可见（或已登记缺席）。

## 何时使用

用户要把一个新 CLI / 协议引擎接进本仓库；或既有引擎升级后要做覆盖面对齐复核。
不适用：修单个引擎的 bug（走 workflow / impl-review）、只加一个模型（改模型目录表即可）。

## 核心红线（违反即回退，不许「先这样后面再补」）

1. **禁静默吞错**：协议字段名写错、方法被拒、解析失败，一律走 `compatAudit.record(...)`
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
    `subagentTranscript` / **`turnUsage` / `backgroundLedger` / `subagentStream`** 等共享件
    已覆盖的能力，**适配器里不许再写第二遍**；也不要新增手写引擎数组
    （用 `Record<EngineId, …>` 或 `satisfies` 让编译器兜住）。
    **门禁会拦**：`test/engineParity.guard.ts` 的 `DENY_RULES` 已覆盖八条
    （虚拟路径正则 / `chars÷1.7` 估算 / `cached > input` 嗅探 / 本地用量算术 /
    裸计数账本 / 本地 `emitBackgroundStatus` / 转录下标记账 / 本地转录节流器）。
    新引擎**不许**把这些形态带回来 —— 命中即门禁红。
12. **禁假绿**：不许为让门禁过而把矩阵格子改 `waived`、写弱理由、或把锚点堆在文件头充数。

## 怎么跑（每阶段开始与结束都跑这三条）

```bash
npx vitest run test/engineParity.test.ts   # 门禁：矩阵 × 源码逐面核对（硬违例必须为 0）
npm run typecheck                          # node + web 双配置（含两个 AST 守卫）
npm test                                   # 全量（含 mobile）
npm run scope:check                        # 改动面边界（需先 --init 声明 allowed）
```

逐面看某个引擎对齐到哪了（新引擎接入时的填空视图）：

```bash
node .agents/skills/engine-onboard/parity-report.mjs                # 总览 + 硬违例 / 弱提示
node .agents/skills/engine-onboard/parity-report.mjs --engine dsh   # 单引擎 30 面逐条表态
```

本 skill 不内嵌扫描实现 —— 门禁在 `test/engineParity.matrix.ts`（矩阵，单一真源）与
`test/engineParity.guard.ts`（抽取器 + 规则）。**开工前先读矩阵**：它是「这个引擎在所有
待登记面上分别怎么处理」的权威清单，也是你接入时要逐格填的表。

## 执行流程（分阶段，每阶段结束都是可用状态）

| 阶段 | 结束时可用 | 必须产出 | 必须过的门 | 可并行子代理 |
|---|---|---|---|---|
| **P0 侦察** | 拿到协议事实，不写生产代码 | 协议探针（帧样本 / 能力清单 / **缺席面清单**） | 每条「缺席」都有原始报文或命令行证据，不许凭猜 | ✅ 每通道一个 |
| **P1 协议层** | 能起进程、发一轮、收一轮 | `src/main/engine/<id>/{X}Adapter.ts` + `resolve<X>.ts` + 单测 | 8 个必需方法全实现；`start/prompt/cancel/dispose` 单测绿 | ❌ 独占 |
| **P2 注册层** | 引擎在选择器/设置页可见、可开会话 | 矩阵 30 面**逐格填值**（`registered` / `waived`+理由）；能 `satisfies Record<EngineId,…>` 的声明点一律改 | `npm run typecheck` 绿 + 门禁无硬违例（零静默漏配） | ⚠️ 仅填格子可并行 |
| **P3 事件与兜底层** | 事件投影正确，UI 不再显示别家语义 | 39 个 `EngineEvent` 映射；**所有 fallback 面显式表态**（走默认也必须说明） | 门禁 `FACE_UNREGISTERED` / `WAIVER_STALE` 为 0 | ✅ 事件层 / 兜底层可拆 |
| **P4 子代理层** | 任务卡 / 过程流 / 结果三件套correct | 见 `references/03-subagent.md`：任务书捕获、过程流治理、结果落点、`receipt` vs `background` 二分 | 三件套在桌面端验过；缺席面在矩阵写 `waived` + 机制理由 | ✅ 任务卡 / 过程流 / 结果 三路 |
| **P5 双端 UI** | 移动端与桌面一致 | 卡片字段、i18n 双键、引擎名走 `ENGINE_LABELS` 单一真源 | 移动端不新增手写引擎名表；`npm run build:mobile` 绿 | ✅ 桌面 / 移动 |
| **P6 契约锚点** | 老坑不会重演 | 见 `references/04-pitfalls.md` 的坑位清单，逐条在**该引擎测试目录内**写紧贴用例的锚点注释 | 门禁锚点检查命中且未被 skip | ✅ 按坑位分派 |
| **P7 收尾** | 全量强制、可提交 | 文档一条；scope 声明完整 | `typecheck` + `test` + 门禁 三绿；**无新 `legacy` 格子** | ❌ |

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
- [ ] `npm test` 绿（注意本机 `resolveClaude.test.ts` 有已知环境性失败，需定点复跑归因）
- [ ] `npm run build:mobile` 绿（移动端有独立 tsconfig，不在根 typecheck 覆盖内）
- [ ] 矩阵 30 面逐格有值；每个 `waived` 都有**机制级**理由；**本引擎没有 `legacy` 格子**（已机制化：不在 `LEGACY_BASELINE_ENGINES` 基线名单里的引擎出现 legacy 格 = 硬违例 `LEGACY_NOT_FOR_NEW_ENGINE`）
- [ ] P6 坑位锚点在该引擎测试目录内命中，且紧贴真实用例（未被 skip）
- [ ] 无新增手写引擎数组；无重复实现共享件已覆盖的能力
- [ ] 子代理三件套在双端验过（或矩阵 `waived` + 证据）
- [ ] 12 条核心红线逐条自查，无一条「先欠着」
- [ ] `npm run scope:check` 绿；文档已补一条

## 相关分册

| 文件 | 内容 |
|---|---|
| `references/01-registries.md` | 待登记面清单与「有无编译期强制」 |
| `references/02-contract.md` | `EngineAdapter` 全成员 + `EngineEvent` 全量 + 降级矩阵 |
| `references/03-subagent.md` | 子代理三件套逐字段要求（任务卡 / 过程流 / 结果） |
| `references/04-pitfalls.md` | 10 类元坑 + 逐引擎坑索引（含 file:line 证据） |
| `references/05-ui-parity.md` | 双端卡片字段要求 + 静默兜底点 + engineId 硬编码白名单 |
| `references/06-current-status-semantics.md` | 七引擎逐字段**现状快照**（用量/账本/子代理流/工具卡/错误面的差异矩阵）+ **S1–S5 各批的实施结果与未做项** —— **设计新提取物前必读**；快照非契约，代码变了以代码为准 |

## 已提取的共享件（新引擎接入时**直接用**，不要重写）

| 模块 | 覆盖什么 | 谁在用 |
|---|---|---|
| `src/main/engine/toolCard.ts` | 工具卡构造（标题清洗策略 / 有值才建键 / 补算 +N−N / 虚拟路径过滤 / 空 id 守卫 / 终态防回退） | 全部 6 家 |
| `src/main/engine/turnUsage.ts` | 三桶 → 总上行、缓存语义归一（**幂等**，但对加法不成立）、`totalTokens` 重算、`chars÷1.7`、`snapshot ≡ finish` 同源 | 全部 6 家（codex 只用纯函数层，见其导入处的说明） |
| `src/main/engine/backgroundLedger.ts` | 后台任务账本（语义化动词 / key 幂等 / tombstone / pending TTL / **清零与登记必发快照**） | claude / codex / KAP / opencode（**omp 按设计不并入**） |
| `src/main/engine/subagentStream.ts` | 子代理过程流组装（续写游标 / 环形窗口 / 尾沿现场读值 / 结构事件先冲刷 / 进度行 / 按 id 修补） | claude / codex / KAP / opencode |
| `src/shared/virtualPath.ts` | 虚拟命名空间路径判据 | 适配器 / SessionManager / changeTracker / 渲染层 |
| `src/shared/usageSummary.ts` | 读时归一（存量行安全网）+ **渲染层/移动端可用的** `normalizeInputTokens` | 统计聚合 / 移动端 |

配套强制：`test/engineParity.guard.ts` 的 `DENY_RULES`（八条，见红线 11）+ `test/engineParity.test.ts` 的自检（注入合成样本断言八条规则真会拦、正例零误报）。
