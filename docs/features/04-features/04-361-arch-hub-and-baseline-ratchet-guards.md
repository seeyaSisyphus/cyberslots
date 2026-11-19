# 4.361 架构枢纽纯度守卫与全仓基线防膨胀闭环（H1–H4 · 20 份基线单一判据 · `Baseline-Regression` 尾注 · P3/P4 跨引擎接缝包）

> 2026-11-19 落地：接续 4.360（架构整改落地与防退化门禁收口）后，用户要求「怎么防止后续这块的架构被越改越乱再出问题 → 处理好」，本批把两条**还没被机器守住的退化路径**钉成门禁，并把验证过程暴露的两处真实阻断一并修掉。判据：**功能设计遗漏补齐**（治理体系的两个盲区，不是纯重构）——① **枢纽只剩体量政策、没有结构纯度判据**：4.360 把 `SessionManager` 等巨型文件拆分之后，`src/shared/types.ts`（barrel）、`src/main/ipc.ts`（薄聚合）、`src/main/remote/rpcHandler.ts`（字典派发）、`src/main/app/sessionPort.ts`（纯类型端口）四处「拆薄的成果」只有 `arch-budget-guard` 的粗粒度体量上限可依，谁把本地声明塞回 barrel、谁在 `ipc.ts` 里 `ipcMain.handle`、谁把 `SessionManager` 类型重新引回端口，四类退化都不会红；② **20 份基线/白名单各有各的判据、且没有提交关口**：每份基线由各自脚本比对，但「这份基线文件被手改膨胀」这件事只在跑该脚本时才发现，`commit-msg` / `land` 关口零校验，`Baseline-Regression` 这类「涨债必须写明理由」的纪律无从落地。

- **关联文档**：[04-360-architecture-refactor-and-guard-hardening.md](04-360-architecture-refactor-and-guard-hardening.md)、[04-344-runtime-invariant-ledger-and-adapter-epoch.md](04-344-runtime-invariant-ledger-and-adapter-epoch.md)、[04-355-engine-arch-v2-canonical-ir-and-coordinators.md](04-355-engine-arch-v2-canonical-ir-and-coordinators.md)、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **涉及核心文件**：`scripts/arch-hub-guard.mjs`（新增）、`scripts/baseline-ratchet-guard.mjs`（新增）、`scripts/lib/baselineDiff.mjs`（新增）、`scripts/lib/gitTrailers.mjs`、`scripts/git-hooks/commit-msg.mjs`、`scripts/install-hooks.mjs`、`scripts/land.mjs`、`scripts/run-gates.mjs`、`scripts/seam-packs.json`、`scripts/run-seam-tests.mjs`、`scripts/engine-compatibility-engine-tests-baseline.json`、`package.json`、`src/main/engine/claude/ClaudeAdapter.ts`、`src/main/engine/session/sessionLifecycleOpsCoordinator.ts`、`src/main/engine/pi/PiAdapter.test.ts`。

---

## 一、架构枢纽纯度守卫 H1–H4（`scripts/arch-hub-guard.mjs`）

四个枢纽各一条结构判据，退化即红（fail-closed：文件缺失、TS 语法诊断、解析失败一律阻断）：

| 枢纽 | 判据 | 反例 |
|---|---|---|
| **H1** `src/shared/types.ts` | **纯 barrel**：只允许带 `from` 的 re-export，禁止本地声明与普通 `import` | 把 `interface X {}` 或 `import { a } from 'b'` 塞回桶文件 |
| **H2** `src/main/ipc.ts` | **薄聚合器**：禁止导入/调用 `ipcMain`（`handle`/`on`/`handleOnce`/`once`），体量紧上限 ≤20 分支 / ≤120 语句 / ≤12KB | 直接在这里注册 handler，或把业务逻辑堆进来 |
| **H3** `src/main/remote/rpcHandler.ts` | **纯字典派发**：`RpcHandler.handle()` 禁止 `switch` 且 ≤10 条语句，文件 ≤60 分支 / ≤240 语句 / ≤24KB | 在 `handle()` 里写 `switch (method)` 分支树 |
| **H4** `src/main/app/sessionPort.ts` | **显式端口纯度**（契约 619）：全文件只允许纯类型语句，零 `SessionManager` 引用，必须导出 `SessionQueryPort` 与 `SessionCommandPort` | 引用 `SessionManager` 类型、写运行时函数、把两端口合并成 `Pick<SessionManager, …>` |

- **接线**：`package.json` 的 `typecheck:web` 链尾追加 `node scripts/arch-hub-guard.mjs && node scripts/baseline-ratchet-guard.mjs`（日常类型链即拦），另加独立脚本 `npm run arch:hub:guard`；`scripts/run-gates.mjs` 登记 `arch-hub:selftest` 进 `ci-static` 聚合。
- **自检（`--selftest`）**：真仓 4 枢纽正例 + 合法夹具正例 + **10 个反例**（H1–H4 每类至少一条）逐条必须被拦截，证明门禁真的会红。
- **接缝联动**：`scripts/seam-packs.json` 的 `remote-ipc-rpc-parity` 与 `session-coordinators` 两个接缝包把 `scripts/arch-hub-guard.mjs` 列入 `scripts`，改 IPC / RPC / 会话端口时接缝跑顺带复验枢纽纯度。

## 二、基线/白名单单一判据与提交关口防膨胀闭环

- **单一判据（`scripts/lib/baselineDiff.mjs`，新增）**：`scripts/*-(baseline|allowlist).json` 的**登记表 + 结构校验 + 「只减不增」判据**收成一份真源 —— `REGISTERED_BASELINE_SCHEMAS`（**20 份**，含 oxlint / deps / arch-budget / coverage 三档 / airspace 两档 / engine 兼容性三档 / 契约绑定 / fixture / 生命周期旁路 / 字面量计数 / onboarding / rpc-wire / tracked-artifacts）、`validateBaselineDocument()` 结构校验、`detectBaselineRegression()` 按 12 类 schema 判「新增 / 计数上升 / 策略上调 / 删除文件」。
- **注册审计（`scripts/baseline-ratchet-guard.mjs`，新增）**：扫磁盘上全部基线文件与注册表双向对账（**磁盘有而表里没有 = 漏管**、**表里有而磁盘没有 = 腐烂**），再逐份跑结构校验；当前 **20 份 / 注册 20 / 零漏管**。自检覆盖「未登记新基线被检出」「注册项磁盘缺失被检出」「8 族收紧必须放行」「膨胀与删除必须阻断」。
- **提交关口（`scripts/git-hooks/commit-msg.mjs`）**：以前只校验 `Defect-Class` / `Found-By` / `Behavior-Change` / P2 翻转，现在额外用 `collectStagedBaselineRegressions()` 比对 `HEAD` 与暂存区（`:0`）的每份基线——**收紧零摩擦放行，膨胀或删除必须在提交信息尾注写有效 `Baseline-Regression: <理由>`**（`none` / `n/a` / `-` 这类敷衍理由按无效处理）。自检新增 3 条：收紧放行、无理由膨胀拒绝、`Baseline-Regression: none` 拒绝、带真实理由放行。
- **合入关口（`scripts/land.mjs`）**：`validateCommitPolicy` 在逐提交策略校验阶段同样注入 `collectCommitBaselineRegressions(cwd, sha, files)`，**合入历史里的膨胀提交一样拦**（不是只在本地钩子拦一次）；自检验证「无理由膨胀 → land 拒绝」「补上理由后 → land 通过」。
- **钩子镜像（`scripts/install-hooks.mjs`）**：`SYNC_FILES` 追加 `scripts/lib/baselineDiff.mjs`，保证 `.git/hooks` 的镜像副本也能 require 到新判据（漏同步会让钩子在别的克隆里 `ERR_MODULE_NOT_FOUND`）。
- **判据不在两处各写一遍**：钩子与 land 共用同一个 `baselineDiff` 模块，杜绝「本地放行、合入报错」这类口径分叉。

## 三、接缝包补 P3/P4 跨引擎一致性（`scripts/seam-packs.json` / `run-seam-tests.mjs`）

- **新增接缝包 `engine-pipeline-conformance`**：命中面 `src/main/engine/ir/**`、`src/main/engine/*/*Adapter.ts`、`*WireDecoder.ts`、`dialect/**`、`dialect.ts`、`dialectInbound.ts`、`src/main/app/sessionPort.ts`、`src/shared/engines/**`；强制跑 P3 六件（槽位隔离 / 代次陈旧隔离 / 后台排空结算 / 用量汇总 / 征询形状 / 计划文档交接）+ `p4.virtualEngineExtensibility` + `dialectInboundAllEngines`，脚本侧并行 `engine-lifecycle-bypass-guard` / `arch-hub-guard` / `check-deps`。
- **既有包扩面**：`engine-ir-lifecycle-session-shared` 补 IR 内核测试与 `engine-lifecycle-bypass-guard`；`session-coordinators` 命中面加 `src/main/app/sessionPort.ts`，测试补会话握手 / 宿主控制接线 / 启动复位竞态 / tower 快照；`remote-ipc-rpc-parity` 命中面加 `src/shared/types.ts`、`src/shared/domain/**` 并挂 `arch-hub-guard`。
- **自检（`run-seam-tests --selftest`）**：新增两条正向断言——改 `ClaudeAdapter.ts` 必须命中 `engine-pipeline-conformance`；改 `sessionPort.ts` 必须**同时**命中 `session-coordinators` 与 `engine-pipeline-conformance`（防有人把命中面写成单包）。
- **口径**：接缝包总数 **13**，`--validate-only` 校验全部引用路径存在（fail-closed，引用不存在的测试文件直接报错）。

## 四、验证暴露的测试债清理与基线收紧（132 → 121）

- **Pi 自动压缩两例改走公开接口（`src/main/engine/pi/PiAdapter.test.ts`）**：原用例用 11 处 `as any` 私有穿透（替换 `requireChannel`、读私有 `contextUsed`）伪造 `get_session_stats`，既重复覆盖既有 `compact()` 用例已守的契约，又把私有实现焊进测试。改为 `FakePiChannel` 的**公开 responder**（构造期注入 `get_session_stats` 应答）+ `assistantMessage()` 构造入站消息，断言改为只看**出站事件**（`usage.update` 必须出现 `used=1492`、不得出现 `used=153`，`turn.ended.usage.apiCalls === 1`），不再读任何私有字段。
- **Kimi `KapServerHost` T4b 用例改走公共入口**：原用例反射访问私有 `tryAdopt`，改为经 `detectAtStartup()`（复用同一条采纳逻辑）复测「注册表说活着 → 采纳」路径。
- **基线是收紧不是膨胀**：`scripts/engine-compatibility-engine-tests-baseline.json` 由 **132 → 121** 条身份（删掉上述测试改写腾空的 11 条旁路身份，`rules: as-any=0`），`--update-baseline` 只允许下调，杜绝「先把违规记进基线再说」。

## 五、验证暴露的两处运行期阻断修复

- **① Claude 协议配置读已解析管线 profile（`src/main/engine/claude/ClaudeAdapter.ts`）**：构造子控制器时用的是 `opts.protocolProfile?.{background,usage,subagentCard,question,compaction,retry}`（调用方不传就全 `undefined`，且类型上可能为空），而 `EngineSessionPipeline` 构造时已用 `resolveProtocolProfile()` 把默认值装配进 `this.pipeline.profile`。改为统一读 `this.pipeline.profile.*`（`questionProfile` 从条件展开改为直接赋值）——**同一份分辨率只有一处**，子控制器拿到的永远是装配后的真值，类型空值错误一并消失。
- **② 会话关闭闸门在销毁广播前释放（`src/main/engine/session/sessionLifecycleOpsCoordinator.ts`）**：`closeSession()` 全程持 `closingSessions` / `closingInFlight` 互斥，并在**广播** `session.status: closed (detail: destroyed)` 之后才在 `finally` 里释放。监听器是同步回调：会话关闭的下一拍立刻投递新消息时，会被仍在闸门上的「会话关闭中」拒绝（实测为会话关闭竞态的失败用例）。新增 `releaseClosingForDestroyedBroadcast()`，「销毁广播已越过全部同步清理」这一刻先释放闸门再广播 —— 闸门保护的是清理过程，不该顺带保护后续投递。

## 六、验证与待实测

- **门禁与自检（终态）**：`arch-hub-guard` **4 枢纽全通过**（`--selftest` 10 反例全拦截）；`baseline-ratchet-guard` **20 份零漏管**（`--selftest` 8 族收紧放行 + 膨胀/删除阻断）；`commit-msg --selftest` OK（含基线理由硬门禁）；`land --selftest` OK（含逐提交基线膨胀拒绝）；`run-seam-tests --validate-only` **13 包**全路径存在、`--selftest` OK；`run-gates --selftest` 通过（26 聚合 / 71 门禁）。
- **定向单测**：`src/main/engine/pi/PiAdapter.test.ts` **79 例全绿**；此前同批 `typecheck:mobile` 与 `SessionManager.adapterEpoch` / `dialectInboundAllEngines` / `hostControlWiring` / `sessionCoordinators.unit` 四文件 **61 例全绿**。按契约 417 **未跑全量**。
- **并发态说明**：`engine-compatibility-guard` 的 stock 计数会被并行会话在途改动推高（本批提交时点他人在 `SessionManager.antigravity.test.ts` / `antigravityRecovery.test.ts` / `KimiKapAdapter.test.ts` 新加 7 条旁路，本批文件贡献 0 条），这类红灯归并行会话收口，不得用 `--update-baseline` 抹平。
- **待用户实测**：① 正常开会话发消息 → 中途关闭该会话 → 立刻新建/重发消息，应正常受理且不再报「会话关闭中」；② 任一会话发起一次提问/审批与一次压缩，Claude 引擎的提问卡、用量与压缩卡照常出现（协议配置读取改道后行为不变）。

## 七、行为口诀（防退化）

> **「桶文件只准 re-export，IPC 只准装配，RPC 只准查字典，端口只准纯类型；基线只减不增，增要写理由，钩子和合入同一把尺；测试别穿私有墙，穿透一次记一笔债。」**
