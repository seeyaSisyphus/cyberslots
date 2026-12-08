# AGENTS.md

CyberSlots（赛博老虎机）— Electron 多引擎 AI 赛马桌面客户端（claude / codex / kimi / opencode / omp / pi / dsh / antigravity）。
主进程 `src/main`，渲染层 `src/renderer/src`（React + Tailwind + zustand），共享类型 `src/shared`。

各子系统架构与模块职责详见 [`docs/agents/architecture.md`](docs/agents/architecture.md)。

## 规则路由（强制）

<!-- agents-index:start -->
**动手前按改动面命中下列领域（可多命中）**：打开对应 `docs/agents/<域>.md`，按关键词检索相关契约并读完正文再动手。契约正文只在领域文件，本区只做路由。
契约编号全局稳定，代码里以「契约 N」引用；查编号或按关键词找契约 → [`docs/agents/INDEX.md`](docs/agents/INDEX.md)（全量标题索引，生成物），再到领域文件搜 `^N\. \*\*` 读正文。
新增/修改契约：编辑领域文件 `## 契约` 节，然后运行 `node scripts/agents-md.mjs sync`（重生成 INDEX.md 与本标记区，勿手改）。契约正文与标题**禁止回流 AGENTS.md**：`agents-md check` 守 AGENTS.md ≤ 32000 字节。

- **移动端 / PWA** → [`docs/agents/mobile.md`](docs/agents/mobile.md)：`mobile/src/**` 任何改动；手机端交互、手势、抽屉/弹层、软键盘、触觉、PWA 安装与更新、语音输入（双端共享视觉另读 ui.md）
- **赛马（模型竞速）** → [`docs/agents/race.md`](docs/agents/race.md)：`src/main/race/**`、`src/renderer/src/components/race/**`、移动端赛马面板；角色/环节/审计/产物/rail/重跑
- **引擎适配层** → [`docs/agents/engine.md`](docs/agents/engine.md)：`src/main/engine/**`；协议帧、子代理/后台任务、提问与审批、模型目录、能力面、Goal、steer、切引擎、用量入账、CLI spawn/升级
- **会话 / 消息库 / 用量与费用** → [`docs/agents/session.md`](docs/agents/session.md)：会话生命周期、消息库、用量/费用（`src/main/usage`、`src/main/storage`）、定时/自动任务（`src/main/cron`）、归档/删除、侧栏会话列表、标题生成、压缩、错误重试
- **远程控制 / 中继 / 跨端** → [`docs/agents/remote.md`](docs/agents/remote.md)：`src/main/remote/**`；中继链路、跨端 RPC/推送/投影、跨端设置合并、手机端附件与图片链路、待审批投影
- **工作区 / Worktree / Git** → [`docs/agents/worktree.md`](docs/agents/worktree.md)：`src/main/worktree/**`、任何 git 子进程；影子 git、隔离工作区与合流、文件预览与变更清单、数据目录迁移
- **内置浏览器 / 电脑控制** → [`docs/agents/browser-computer.md`](docs/agents/browser-computer.md)：`src/main/webbrowser`、`src/main/browser`、`src/main/computer`；内置浏览器窗口/网络/下载/权限闸、录制、桌面侧车
- **双端 UI 规范** → [`docs/agents/ui.md`](docs/agents/ui.md)：渲染层任何视觉/交互改动（桌面及双端共享）：弹层/浮层、滚动与贴底、TopRails、输入框、Markdown/代码块、工具卡、圆角/动效/主题
- **工程流程 / 门禁 / 测试** → [`docs/agents/process.md`](docs/agents/process.md)：`scripts/**`、测试/门禁/构建/打包、性能/热路径/预算/豁免、i18n 新增键、原子写、开机自启注册、公共件提取与架构体量棘轮
<!-- agents-index:end -->

## 常用命令

- 开发：`npm run dev`（HMR）/ `npm run dev:frozen`（关 HMR）
- 类型检查（改完代码必跑）：`npm run typecheck`（= node + web 双配置）
- 单测（agent 默认只跑定向）：`npx vitest run <file...>` / `--changed` / `--dir <dir>` / `-t <pattern>`；全量只在 CI/发布或用户明确要求时跑：`npm run test:full`（受控入口：`npm run check:ci:behavior` / `check:ci:coverage` / `npm run dist`）。只跑定向时报告必须注明「未跑全量」（契约 417）。
- 改动面检查（收尾必跑）：`npm run scope:check`（越界改动必须回退或经确认扩展，见「改动边界（强制）」）
- 构建 / 打包：`npm run build`（先跑 typecheck）/ `npm run dist`（先跑 typecheck + test，覆盖全部 dist:* 入口；紧急跳过 `node scripts/dist.mjs --skip-checks`）
- 打包闸口两档（`scripts/dist.mjs`）：**通用档**（typecheck + `test/packGate.smoke.test.ts` 测试基建自检，秒级）每个 dist 入口都跑，但严重度分级：发布态入口整条 `npm run typecheck` 阻断；`pack:dir` 只让产物正确性项阻断（`typecheck:node` / `typecheck:mobile` / web 的 tsc 本体 / `hooks-guard` / 基建自检），`typecheck:web` 链上其余治理与棘轮守卫（`contract-verify` / `arch-budget` / `check-reuse` / `ui-guard` 等）及 `typecheck:tests` 失败只告警、照常出包（收尾醒目列出；守卫清单从 `package.json` 逐段派生，新增守卫默认落告警档）。理由：并行会话与文档会话各自收尾后，治理门禁常在整合态变红，与产物能否运行无关，却让 `pack:dir` 几乎每次被挡。**全量档**（`npm test`；人工入口 `npm run test:full`）只在发布态入口（`dist` / `dist:win` / `dist:installer` / `dist:portable`）默认跑。`pack:dir` 是开发自测产物，默认免全量（要跑加 `--full-test`）。理由：全量里有一批负载敏感用例（真 git 子进程 / 墙钟性能断言）在 8 核满载下会假红，会把「打包失败」与「代码有问题」搅成同一信号。**单测超时口径**：全局 `testTimeout` 为 60s（`vitest.config.ts`），显式超时一律 ≥60s —— 真 git/文件系统子进程在满载下会被 I/O 争用顶到 20s 以上，健康用例会精确卡在超时线上假红；超时不削弱断言强度，退化实现照样会红。墙钟性能断言取宽阈值并注明实测依据（隔离值 + 满载值 + 退化基线）。**测试基建自检不可省**：`createRoot` 挂载后清空 `document.body` 却不 `unmount()` 会让 vitest 记 unhandled error —— 用例全绿也把退出码打成 1（2026-09-29 `Composer.goalRounds` 事故，pack:dir 每次必挂）。
- OS 图标重新生成：`node scripts/gen-icon.mjs` → 产出 `resources/icon.png`
- 移动端 PWA 部署：`npm run deploy:all`（部署目标与操作方式属运维数据，见本地 `.dev/server.md`，不入库）

### 机器化门禁（棘轮模式：存量记基线，只减不增）

约定：**每条写进本文档的规则，都必须有一个可执行门禁**，且门禁统一编排进 CI。新增门禁必须带 `--selftest` 反例（证明它真会红，而不是永远返回「通过」）。

- **一次跑齐**：`npm run check:ci`（= 调度器 `scripts/run-gates.mjs` 的 `ci-all` 聚合）。本地与 CI 读**同一份**门禁声明，口径不可能分叉；`npm run check:ci:static|behavior|coverage` 对应 CI 三条 lane。`npm run gates:list` 看依赖图。
- **仓库卫生** `npm run verify:artifacts`：拦住一次性散落物入库（数字名 / `$null` / `.tmp-*` / `patch*.txt` / `__patch_*.py` / `scripts/probe-*.mjs` / `scripts/tmp-*`）。存量见 [清理清单](docs/tracked-artifacts-cleanup.md)，逐个人工确认后 `git rm --cached`（**保留磁盘文件**）再 `--update-baseline` 收紧。
- **最小规则集 lint** `npm run lint`（oxlint，仅 `no-unused-vars` + `no-floating-promises`）：规则面刻意只有 2 条，不引入风格规则。**改代码时不要顺手全量 `--fix`**（见「改动边界」）。
- **覆盖率棘轮** `npm run check:ci:coverage`（= `test:coverage` + `coverage:guard` + 自检）：按顶层目录（`src/main`、`src/renderer`、`src/shared`、`src/preload`、`mobile/src`）记基线，只许涨不许跌。基线在 `scripts/coverage-baseline.json`。
- **测试执行分级** `node scripts/test-policy-guard.mjs`：守住契约 417 的 `test:full` 入口、文档与 engine-onboard skill 指引不漂移；真校验与 `--selftest` 均已挂进 `typecheck` 链与 CI static lane。它**不拦截运行时全量**（advisory 规则，执行靠 agent 遵守）。
- **决策记录** `.agents/notes/`：只在取舍过程值得留存时写（机械改动不写）。强制 `## Alternatives considered` 章节；`archived/` 冻结（sha256 封印，改一个字节即红）。见 [notes/README](.agents/notes/README.md)。门禁 `npm run notes:guard` 已挂进 `typecheck` 链。
- **会话回放快照** `test/snapshots/<engine>/<scenario>/`：录制的 wire 帧经**真实**适配器归一化后与 `expected.json` 比对，防上游 wire 格式漂移（字段改名/搬层会导致消息静默丢失且不报错）。`CS_SNAPSHOT=replay`（默认，CI 用）/ `record` / `refresh`；后两者需 `CS_SNAPSHOT_ALLOW_WRITE=1` 才写盘。**上游升级导致快照红时，先看 diff 判断新行为是否正确，再决定改代码还是刷新期望**。
- **持久化版本纪律** `src/main/config/schemaVersion.ts`：单一 `SCHEMA_VERSION` + append-only 迁移（每代一个 `migrate-vN-vN+1`，**永不改写历史迁移**）。迁移前旧文件另存为 `*.v<N>.bak`（**旧文件永不静默改写**），已是当前代则不写盘。
- **本地 pre-commit 钩子**：`node scripts/install-hooks.mjs` 安装（`.git/hooks` 不进版本库，新克隆必须跑一次）。钩子只对**暂存文件**跑秒级 lint；全量门禁在 CI。
- **门禁自检**：每个门禁都支持 `--selftest`。改动门禁本身后必须跑它，并在 CI 里保留该步骤 —— 否则门禁可能已经瞎了却没人知道。


## 改动边界（强制）

- **开工先声明允许改动面**：执行 `node scripts/scope-guard.mjs --init` 生成**本会话专属**的声明文件 `.dev/scope-session-<session-id>.json`（默认路径按会话标识自动派生，自动快照当前脏工作区作基线），填好 `task` 与 `allowed`（本次允许修改的文件/目录，按最小必要声明）；同时写明目标与验收步骤。任务边界变化先更新声明再继续。
- **多对话并发纪律**：声明文件按会话隔离，`--init` / `--refresh-baseline` 互不覆盖；但**隔离的只是声明、不是改动集** —— 共享同一工作树时，别的会话在基线之后新改的文件会出现在本会话的越界清单里，那是**他人改动**，只许点名归属与说明，**严禁回退、改写或替对方提交**（契约 359）。同一会话派生的子代理共用父任务的声明文件，不要各自 `--init`。取不到会话标识（非会话式 shell）时会回落到历史共享路径 `.dev/scope.json` 并打印警告，此时必须用 `--scope <file>` 指定专属声明文件，或改用独立 worktree。
- **只改允许面内的文件**：严禁顺手格式化、重命名、批量重构、`lint --fix` 或「顺手修一下」无关问题；发现无关缺陷/死代码只在回复中报告，不修改。
- **收尾必跑 `npm run scope:check`**：它只校验本会话声明之后新增/变化的文件；出现越界必须回退，或经用户确认后把对应路径补进本会话声明文件的 `allowed` 并说明理由，然后重跑。严禁带着未声明的越界改动收尾或提交。
- **回退优先**：高风险改动回退用影子 git 快照；合并前逐文件核对差异。隔离 worktree 不强制 —— 产品自带 worktree 功能，需要时由用户自行在隔离 worktree 中启动对话。

## 完成定义（强制）

- **验收先行**：开工时写清「用户视角验收步骤」（点哪里、看到什么、期望什么），它就是完成与否的唯一判定标准。
- **实测分级（做不到必须声明）**：当前会话具备真机/真链路能力时优先实测并附证据（真机探针、打包产物、browser/computer use 截图或像素对比）；本项目多数场景做不了真机（工具默认关、需要真机设备或用户环境），此时**严禁声称「已完成」**，必须标注「待用户实测」并给出最小复现步骤（点哪里、看到什么、期望什么）。只在开发服务器看过不算验收。
- **证据三件套**：收尾给出 ①验收证据，或明确的「待用户实测」声明（两者必居其一）②改动清单 ⊆ 允许面（`scope:check` 通过）③检查结果绑定终态变更（改完最后一笔之后跑的检查）。
- **禁止以 typecheck/单测自证完成**：未经实测只能说「待实测/待用户实测」，不得声称「已完成」。

## 文档编写时机（用户决策，强制）

- **禁止在开发任务完成后自动写文档 / 自动更新文档**：除非用户本次任务明确要求，否则不要顺手补 `docs/`、`docs/features/`、`feature_list.md` 等说明文档。
- 文档由用户自己选择时机编写；用户会切换到便宜的模型专门写文档，执行开发任务的贵模型不负责写文档。
- 开发回合结束时不要额外产出文档改动。

## React Hook 规则与静态守卫（强制）

所有 React 函数组件与自定义 Hook 必须在顶层无条件执行，严禁在 early return 之后或在 `if / switch / for / while / try` 等条件/循环块内部调用 Hook（违反会导致前后渲染调度链表错位引发 React #310 错误乃至整树黑屏卸载，2026-08-27 事故）；构建链已通过 `scripts/hooks-guard.mjs`（`typecheck:web` 挂钩）在静态 AST 层面硬性守卫，违规直接阻断编译。

## 日志系统规范（强制）

本程序行为全量留痕、引擎行为归引擎。完整设计与 scope 表见 `docs/logging.md`，要点：

- 主进程用 `src/main/log/logger.ts` 的 `log.info/warn/error/debug(scope, msg, data?, err?)`；渲染进程用 `src/renderer/src/log/logger.ts` 的 `rlog.*`（经 IPC 批量转发主进程落盘）。
- 落盘：`userData/logs/main|renderer-YYYY-MM-DD.jsonl`（JSONL 按天切分，保留 14 天）；`compat-audit.jsonl` 是独立的协议审计通道，不混用。
- **禁止** `console.log/warn/error` 直接表达程序行为（logger 内部镜像除外）；新增模块必须接 logger。
- 引擎 CLI 自己的日志/stdout 正文不进本日志；只记本程序侧：生命周期、spawn 命令行摘要（脱敏）、exit code、意外退出时的 stderr 尾部、协议异常摘要。
- browser/computer 工具服务层用 scope `browser` / `browser.host` / `computer` / `computer.host`：只记动作摘要（动作类型/目标选择器或坐标/耗时/成功否）；截图、页面 DOM、页面正文、输入文本内容**绝不落盘**。
- `data` 只放摘要（id/计数/耗时/路径），禁止正文/payload/消息流（`text.delta` 等事件流绝不入日志）；敏感字段名自动打码，但密钥本身永不入参。
- IPC handler 抛错由 `src/main/ipc.ts` 的统一 `handle()` 包装自动记 error，handler 内不要重复记同一个错。

