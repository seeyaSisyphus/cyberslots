# 4.408 开发者 Dev Harness 自动化测试与可视化验收框架（隔离 profile · 真实 UI 驱动 · 证据链 · 双端配对）

> 2026-12-23 落地：面向开发者的本地自动化测试与可视化验收基础设施。功能完成后可启动隔离 Electron dev 实例，复用固定仓外 profile 的历史数据，通过真实 IPC/CDP/AX/布局扫描完成操作与断言，自动留存日志、错误、性能、截图与结论；手机端可走真实 PairPage 局域网配对。判据为**开发者测试能力新增与隔离、证据、并发边界收口**。代码提交 `4eba51b1`。

## 一、入口与并发语义

- **CLI**：`npm run dev:test -- up|down|restart|doctor|snap|find|act|layout|screenshot|settle|logs|mobile|run`；`--profile <name>` 指定独立实例，`--fresh` 备份后重建，`--live` / `--with-remote` / `--with-mobile` 按需解锁真实能力。
- **单实例边界按 profile 划分**：同一 profile 重复 `up` 只附着现有 Electron，不重复启动；不同 profile 可并行，各自拥有独立 `userData`、沙盒、引擎 HOME、端口、构建输出与启动锁。禁止同一 profile 并发跑测试。
- **默认离线**：默认注入 `src/main/devHarness/scriptedAdapter.ts`，支持 `REPLAY:` 回放、`WRITE:` 沙盒写入、`DELAY:`、`HANG`、`ERROR` 等脚本动作，不调用真实模型；`--live` 才启用真实引擎，且凭据需显式白名单透传。
- **固定仓外数据**：profile 位于源码仓外（默认 `~/.cyberslots-dev/<repoKey>/<profile>/`，可用绝对路径 `CS_DEV_HOME` 重定向），包含 `home/`、`userdata/`、`sandboxes/`、`engine-homes/`、`node_modules` 依赖链接与每 profile 独立 dev 输出目录。生产数据目录与源码仓重叠、相对路径、symlink 绕过均 fail-closed 拒绝。
- **可视化与移动端**：`snap/find/act` 走 AX uid 与真实页面事件，`layout` 跑布局公理扫描，`screenshot` 落盘并登记 manifest；`mobile up --pair` 在隔离 profile 内启动真实 LAN 中继、签发配对码并经真实 PairPage 配对，`mobile down` 先吊销测试设备再回收 Vite，失败保留状态可重试。

## 二、三层能力开关与生产隔离

1. **构建层**：仅 dev/test 构建在显式 `CS_TEST_HARNESS=1` 时接入真实 `src/main/devHarness/` 与 `src/renderer/src/devHarness.ts`；生产构建禁用该环境变量，其他 dev 构建也统一替换为 `stub.ts` / `devHarnessStub.ts`。`scripts/harness/artifact-guard.mjs` 扫描 `out/`、`app.asar`、`app.asar.unpacked` 与 resources，发现控制面、脚本引擎、Renderer Hook、`CS_TEST_HARNESS`/`CS_HARNESS_*` 等哨兵即失败，并接入 `npm run build` 与 `dist`。
2. **运行层**：`harnessEnabled()` 同时要求 `CS_TEST_HARNESS=1` 且 `process.defaultApp === true`；普通 `npm run dev` 不启用，正式打包版即使外部带变量也不启用。Harness 实例以 frozen 模式启动，主进程与 Renderer 不监听热更；改代码后用 `restart` 或重新 `up` 显式加载。
3. **能力层**：默认禁用生产数据目录改写、越界文件/终端、日常 Chrome 模式、远程写通道、PetWindow、托盘/快捷方式/右键菜单/skill 投影与孤儿引擎清扫；`--with-remote` 才启用隔离 LAN 中继并禁止 Tailscale/外部 relay；`--with-mobile` 才启动移动仿真。Harness 通过独立 `CS_DEV_OUT_DIR` 与 `CS_DEV_APP_ROOT` 运行仓外构建，不覆盖生产 `out/`。

## 三、隔离与安全边界

- **主进程权威校验**：`src/main/devHarness/isolationPolicy.ts` 在 `handleIpc`、RPC dispatch、session create/prompt/变更路径、settings、remote 与 send 通道统一校验。会话按 `bootId + runId` 登记所有权，持久化台账允许 Harness 自建会话跨重启驱动；`sessionCreate` 禁用 workspace/worktree/race/derived 派生入口，附件与选区路径必须物理位于沙盒内，变更路径拒绝 symlink 逃逸。
- **引擎与子进程**：各引擎 spawn env 经 `harnessEngineEnv` 净化并重定向到 profile 内 HOME；Antigravity 共享账号槽 1 在 Harness 中禁用；Linux 子进程使用按 profile 隔离的 transient slice，配置失败显式 `degraded`；受管子进程登记 PID 与启动身份并纳入退净核验，身份不可读或 PID 被替换时 fail-closed。
- **远程与移动**：RPC 白名单对齐真实路由（含 `approval.respond`、提示词读写与只读移动查询）；`remoteConfigure` 只允许 LAN provider；配对设备 ID 首见即落盘，重复配对先吊销旧设备，`fresh` 使用本地回收避免离线状态卡死；移动日志 ACK 走 `logId` 确认，未确认/失败条目保留重试并分别计数。
- **日志与错误**：主进程、renderer、mobile 日志统一脱敏与截断；错误签名去掉 ANSI、路径、URL、UUID、hex、毫秒与凭据并保留控制面 endpoint；带引号凭据与常见令牌前缀均打码。`docs/logging.md` 记录 `runId`/`runGeneration`、结构化截断与移动 `logId` 语义。

## 四、证据链与诊断

- **每次 run 固定产物**：`manifest.json` / `actions.ndjson` / `errors.ndjson` / `perf.ndjson` / `report.md` / `artifacts/`；失败动作自动留截图，成功截图由 `screenshot` 登记，`artifactRecords` 绑定动作与页面 URL。
- **结论语义**：故意失败的负向场景用 `expectError`，错误标 `expected:true` 并计入 `expectedFailures`，不判 run 失败；真实失败累计写入 `failureReasons` / `failedActions`，后续成功 flush 不会覆盖。空 `errors.ndjson` 表示 `no-errors`，缺失才表示证据不完整。
- **环境与覆盖**：manifest 记录真实 `hmr`、headless、mobile、coverage 与 blind；移动 UI 观测和移动日志 ACK 分轴，未接入的 ACK 明确标 `unavailable`。`scripts/harness/analyze.mjs` 输出缺失文件、坏行、原始 IPC 分位、全 `perf.*` strict 统计与保守 flaky 判据，缺失日志不伪造 0。
- **退出与清理**：`settle` CLI 默认有界等待 30 秒，`--timeout 0` 保持即时查询供 HANG 反例使用；移动清理结果回写关联 run，清理失败使 run 失败；进程等待把 zombie 归一为退出，瞬时身份读取做有界重试，真实 PID 复用仍拒绝终止。

## 五、开发验收流程

- **Skill**：`.agents/skills/dev-test/SKILL.md` 规定功能完成后的单实例可视化验收、并发边界与强制测试结论格式，并硬性约束**只测不改**（2026-12-24 收窄）：仅执行既有测试与证据收集，不改业务代码、测试与场景、脚本、配置、注释与文档，也不做「改坏实现」自检，问题保留证据后统一在结论汇报；`.agents/skills/test-diagnostics/SKILL.md` 规定只读分析 run、日志、ACK、性能、截图与 flaky 归因。
- **真实 E2E**：`npm run test:e2e` 启动隔离 Electron，按串行场景执行；场景位于 `test/e2e/scenarios/*.scenario.ts`，SDK 在 `test/e2e/sdk/harness.ts`。现有 11 个场景文件覆盖会话持久化/重启、HANG/settle、基准 IPC、隔离拒绝、布局公理、回放、日志 ACK、失败证据、AX 驱动、主输入框提示词、定时任务/SideChat/赛马表单插入，以及真实移动配对与提示词插入。
- **常用命令**：`npm run dev:test -- up` → `snap/find/act` → `layout` → `screenshot` → `settle` → `logs` → `down`；单场景 `npm run test:e2e -- test/e2e/scenarios/<name>.scenario.ts`；自检 `npm run dev:test:selftest`。

## 六、验证与边界（2026-12-23）

- **代码提交**：`4eba51b1 feat(dev): 新增隔离式自动化测试与可视化验收框架`，134 个代码/测试/技能文件，0 文档混入；共享文件按 hunk 精确暂存，剔除同文件其他会话改动。
- **E2E**：完整 Electron 回归 15/16 通过，唯一移动启动超时项修复后单独复验通过（真实 PairPage 配对、连续配对设备回收、提示词插入与计数、三个关联 run `observed` + `cleanupOk:true`）；负向场景 run 为 `errorEvidence:expected-only` / `runOk:true`；最终移动截图绑定 `mobile:pair`，成功 CLI 截图绑定 `screenshot`，图像已人工检查。
- **单测与门禁**：接缝回归 22 文件 **247/247** 通过；`dev:test:selftest`、`analyze --selftest`、`artifact-guard --selftest`、`run-gates/run-seam-tests/verify-tracked-artifacts/check-reuse/land` 自检通过；变更文件 `oxlint` 0 errors；测试 TypeScript 检查通过；settle、recorder、dev entry、移动覆盖均做受控变异确认会红。
- **构建**：生产构建与 desktop-only 构建通过，`artifact-guard` 确认 `out/` 无 Harness 控制面/脚本引擎/Renderer Hook 残留。按契约 417 **未跑全量 Vitest**。
- **已知边界**：移动端为 Chromium 移动仿真而非真机；popup / pet / notify 与裸 IPC 通道按 manifest 显式保留 blind/coverage 状态，不冒充已覆盖；完整 `typecheck:node` 仅剩并行会话 Codex 测试类型错误，与本框架无关。
- **只测不改收口（2026-12-24，代码提交 `efd53c00d`）**：skill 移除「编写活体场景」与「契约 203 改坏自检」的执行指引（改为只跑既有场景、覆盖缺口留待汇报，章节更名「场景执行纪律」），并新增「只测不改」强制约束与失败证据保留、结论集中汇报口径。验证 `node scripts/test-policy-guard.mjs` 与 `npm run scope:check` 通过，接缝包 `dev-harness-e2e` 22 文件 **253 例** + 2 项脚本全绿，按契约 417 未跑全量（11 个活体 E2E 目标仅命中未启动）。
- **行为口诀**：**「开发者显式开 Harness、生产构建物理缺席；同一 profile 单实例、不同 profile 可并行；默认离线脚本引擎；证据 expected 与真实失败分流，清理失败也判失败；测试只测不改、问题集中到结论；截图与日志必须能回指具体动作」**。
