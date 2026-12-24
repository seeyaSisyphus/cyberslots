---
name: dev-test
description: 驱动 CyberSlots 的隔离 Electron Dev Harness：固定仓外 profile、离线脚本引擎、CDP 类型化 API、AX snap/find/act、布局、日志 ACK、E2E 场景与失败证据。开发功能后需要快速启动 dev、复用历史数据、执行真实 UI/业务验收时使用。只执行测试与收集证据，不修改项目代码；发现问题统一在最终回复汇报。
---

# Dev Harness 驱动与场景编排

## 只测不改（强制）

- 本 skill 只执行既有测试、真实 UI/业务验收与证据收集。严禁修改项目代码，亦不得新增、修改或删除业务代码、测试与场景、脚本、配置、注释或文档；不得因测试失败顺手修复、格式化或调整实现。
- 只允许测试命令按既有约定生成运行产物（如仓外 profile、sandbox，以及 `.dev/test-runs/` 下的日志、截图与报告）；不得写入临时修复或伪造测试数据来换取通过。
- 测试中发现问题，保留失败证据并继续执行安全且仍有诊断价值的后续场景，不在中途修复。全部问题、阻断项与未覆盖范围统一留到最终「测试结论」汇报；问题阻断后续链路时停止受阻部分并记录，不得为继续测试而改代码。
- 需要新增或修改测试/场景、进行契约 203 的改坏自检或修复缺陷时，只在最终汇报中列为后续建议，等待用户另行安排；本 skill 不实施。

## 启动与复用

```bash
npm run dev:test -- up                         # 仓外合成 profile，复用历史数据
npm run dev:test -- up -- --profile feature-x # 独立 profile
npm run dev:test -- up -- --fresh             # 先退净并备份到仓外 sibling backups
npm run dev:test -- doctor
npm run dev:test -- down
```

默认目录为 `~/.cyberslots-dev/<repoKey>/<profile>/`（Windows 为 `%LOCALAPPDATA%\CyberSlots-dev\...`）。CI 必须给每次 job 独立 `CS_DEV_HOME`。禁止把 userData、worktrees 或引擎 HOME 放进源码仓。`--live` 才允许真实引擎和显式透传凭据；默认全部走 `src/main/devHarness/scriptedAdapter.ts` 的离线适配器。Harness 实例以 frozen 模式启动（主进程与 Renderer 不做热更监听），避免并行会话改文件把运行中的被测实例重启/打断；若被测代码已由上游任务变更，用 `restart` 或重新 `up` 显式加载新源码。

## 实例与并发语义

- **同一 profile 单实例**：重复 `up` 会读取并附着已存活的 `instance.json`，不会再 spawn Electron；启动/停止由该 profile 的启动锁串行化。
- **不同 profile 可并行**：各自有独立 userData、sandbox、引擎 HOME、CDP/Harness/renderer 端口和进程身份台账。需要多路测试时显式使用 `--profile feature-a` / `--profile feature-b`，或给整次运行独立 `CS_DEV_HOME`。
- **禁止同 profile 并发跑测试**：会话库、日志 ACK、run 租约、截图和 `manifest` 会互相覆盖。需要并行就换 profile，不要靠排队共享同一个实例。
- 单个 E2E job 内 `maxWorkers: 1`、`fileParallelism: false`，场景串行；不同 job/profile 的并行测试不再依赖全局互斥。
- `--fresh` 会先停净并备份当前 profile；`down` 会按进程身份退净。换 profile 前用 `doctor --profile <name>` 确认运行态。

## 功能完成后：单实例可视化验收

先写用户视角验收（启动/点击/看到/期望），再按下面顺序执行；同一个功能只使用一个 profile，完成后再清理或切换下一个功能。

```bash
npm run dev:test -- up                         # 默认 profile；已有实例则附着，不重复启动
npm run dev:test -- snap                       # AX 文本树（uid 可回指）
npm run dev:test -- find "目标文案"
npm run dev:test -- act click-css 'text=目标文案'
npm run dev:test -- layout                     # 几何神谕；blind 退出码 3，违规退出码 1
npm run dev:test -- screenshot --out .dev/test-runs/feature-visual.png
npm run dev:test -- settle <sessionId>         # 默认有界等待 30s；--timeout 0 只查即时状态
npm run dev:test -- logs                       # 主进程/renderer ACK、raw IPC 与 degraded 状态
npm run dev:test -- down
```

- 先验真实 UI（`snap/find/act/layout`），再验业务完成态（`settle`、持久化、必要的 `restart` 后 tail），最后看 ACK/日志；不能只看进程还活着。
- 每个失败动作自动留下 `manifest/actions/errors/perf/report` 与截图；成功截图用 `screenshot` 显式落盘并登记进 `manifest.artifacts/artifactRecords`，路径在返回 JSON 的 `file`。故意失败的负向场景必须传 `expectError`，证据标 `expected:true`，不污染 run 失败率。
- 需要多路并行可视化时，每一路换独立 profile 并分别保存不同 `--out` 路径；不要把多路动作写进同一个 `default` 实例。
- 真实引擎与跨端默认仍关闭；只有显式 `--live` / `--with-remote` / `--with-mobile` 才进入对应通道。

## 高速驱动

```bash
npm run dev:test -- api sessionList --json
npm run dev:test -- api sessionCreate '[{"engine":"kimi","cwd":"<沙盒绝对路径>","modelId":"kimi/k3.1-pro","title":"smoke"}]' --json
npm run dev:test -- api sessionPrompt '[{"sessionId":"<id>","text":"hello"}]' --json
npm run dev:test -- settle <sessionId>
npm run dev:test -- snap
npm run dev:test -- find "目标文本"
npm run dev:test -- act click-css 'text=目标文本'
npm run dev:test -- layout
npm run dev:test -- benchmark 100
npm run dev:test -- logs
```

- `api` 只走真实 `window.cyberslots` invoke 方法；`on*`、File 参数和 fire-and-forget 方法不可用。
- `snap/find/act` 使用 AX uid 和真实页面事件；持续 mutation 返回 cap 时必须失败或改等业务事件，不能当作稳定通过。
- `settle` 必须由主进程返回；`HANG`、重试、排队和后台任务未结清都不是 settled。
- 会话创建只接受 `<profile>/sandboxes/` 内 cwd。信任流程使用 `trustCheck → trustConfirm`，非 live 不传播到真实引擎。

## 场景与 E2E

```bash
npm run test:e2e
npm run dev:test -- run --changed
node scripts/harness/analyze.mjs --run <runId>
```

场景放在 `test/e2e/scenarios/*.scenario.ts`，强类型 SDK 在 `test/e2e/sdk/harness.ts`。普通 Vitest 不运行这些文件；`run-seam-tests` 默认也只跑内存级用例，显式 `--e2e` 才启动 Electron。

已有真实用例：`prompts.scenario.ts`（主输入框）、`promptForms.scenario.ts`（定时任务 / SideChat / 赛马）、`mobilePrompts.scenario.ts`（真实 PairPage 配对后定时任务表单插入）。

## 真实远程配对与提示词

```bash
npm run dev:test -- up --with-remote
npm run dev:test -- mobile up --pair
npm run dev:test -- mobile down
npm run dev:test -- down
```

- 只有 `--with-remote` 才允许 `remoteGeneratePairing`；默认仍拒绝远程写操作。配对码从真实 IPC 产生，手机 PWA 通过真实 `PairPage` 粘贴并连接，禁止手工改 `remote.devices`、伪造 token 或换普通实例绕过 Harness。
- `promptsList` / `promptsSave` / `promptsDelete` / `promptsTogglePin` / `promptsRecordUse` 已加入 IPC allowlist，提示词种子直接用这些接口生成；`promptsImportFile` / `promptsExportFile` 等原生文件对话框仍禁用。
- 页面有多个输入框时，触发器选当前浮层的最后一个 `[data-testid="prompt-picker-trigger"]`，提示词行按标题匹配，不要点背景主输入框或列表第一行。断言受控 textarea 更新时再轮询值，别在 React 刷新前读空值。
- `mobile up --pair` 只证明 Chromium 移动仿真 + 真实 LAN 配对，不等同真机；真机仍需设备/CDP 或手工验收。移动动作会生成独立 run 的 `manifest/actions/errors/perf/report` 并登记截图；`coverage.mobile=observed` 与 `mobileLogAck=unavailable` 是两条不同证据轴，不能把 UI 已观测写成移动日志 ACK 已覆盖。

## 场景执行纪律

1. 先写用户视角验收：启动什么、点击什么、看到什么、期望什么。
2. 创建的数据只清当前 run；不导入生产 profile，不碰真实仓库。
3. 只运行已有场景；不得新增或修改场景，也不得为契约 203 的「能红」自检改坏实现。发现覆盖缺口时记录并在最终汇报。
4. 不拿 `console.error/warn 未调用` 当判据；用真实消息、磁盘状态、进程身份、ACK 计数或结构快照。
5. 失败必须留下 `manifest/actions/errors/perf/report`、签名、截图和可解析 JSONL；`mobile: unavailable` 等盲区必须显式保留。
6. 只跑定向时报告「未跑全量」。

脚本命令：`REPLAY:<test/snapshots/**/expected.json>` 回放归一化事件；`WRITE:<相对路径>:<内容>` 写沙盒；`DELAY:<ms>:<正文>` 延迟；`HANG ...` 保持回合；`ERROR ...` 产生错误收尾。真实 wire 的归一化仍由 `test/snapshot/**` 与 `productionComposition.smoke.test.ts` 验证，活体回放不能替代它们。

## 收尾

```bash
node scripts/run-seam-tests.mjs --files <改动文件CSV>
npm run dev:test:selftest
npm run scope:check -- --scope .dev/scope-session-<id>.json
```

真实 Linux/Windows 环境能启动时必须附启动、操作、重启恢复、退净证据；无法启动时明确写「待用户实测」和最小复现步骤。

## 测试结论（强制，回复必须以此收尾）

每次执行本 skill 后，最终回复必须直接给出结论，不得只罗列命令输出或让用户自行判断：

- **未发现问题**：以 `## 测试结论：通过，未发现问题` 开头，随后列出实际运行的场景、关键断言和证据路径；只跑定向时注明「未跑全量」。
- **发现问题**：以 `# 发现问题：测试未通过` 大标题开头，随后逐项写明失败现象、实际与期望、对应 `文件:行号`、复现命令、证据/截图路径和下一步。断言失败、清理失败、非预期 renderer/主进程错误、ACK degraded、布局违规或该通过的构建/门禁失败，均属于发现问题，不得写成“基本通过”。
- **无法完成实测**：以 `## 测试结论：待用户实测` 开头，列出未验证范围与最小复现步骤；不得用 typecheck、lint 或单测代替真实 UI 验收。

结论必须绑定被测工作树最终状态下的检查。其他并行会话或既有问题与本任务问题分区列出，不能把无关红项包装成本次回归，也不能借无关红项掩盖本次失败。
