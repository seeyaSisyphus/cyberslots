# 4.304 硬件性能诊断扫描 skill（perf-diagnostics）

> 2026-10-01 落地：承接同批次落地的硬件性能监控与全机进程归属诊断（[04-285](04-285-device-performance-monitor-and-overload-alert.md)），针对用户诉求「分析收集到的性能数据能做成一个 skill 吗？指明去哪里找数据、各项指标的按钮等」，以**读时归一**思路落地的项目级 agents skill——不改一行业务代码，把散落在每日主进程日志与诊断报告里的性能数据聚合为单一排查入口，并内置「数据在哪 / 按钮在哪」两张速查表。

- **关联文档**：[04-285-device-performance-monitor-and-overload-alert.md](04-285-device-performance-monitor-and-overload-alert.md)（被扫描数据的生产者）、[04-181-browser-computer-errors-scan-skill.md](04-181-browser-computer-errors-scan-skill.md)（同类「读时归一」skill 先例）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **涉及文件**：`.agents/skills/perf-diagnostics/SKILL.md`（skill 指引）、`.agents/skills/perf-diagnostics/scan.mjs`（纯只读扫描器，零依赖、node 直接跑）、`src/main/system/processDiagnosis.ts`（`--live` 复用的纯逻辑，本批次新增 `detectAppRoot`）。

---

## 一、背景与设计取舍

用户问：上一批落地的性能数据（告警事件流 + 诊断报告）能否做成 skill，并**指明去哪里找数据、各项指标的按钮在哪**。

沿用 [04-181](04-181-browser-computer-errors-scan-skill.md) 已验证的**读时归一**路线：数据本已结构化落盘（JSONL 事件 + JSON 报告），固化扫描配方为 skill 即可聚合查看，零代码改动、当天可落地。与写时归一（专属落盘通道）相比，对「统一查看、集中分析」这一目标等价。

两处相对先例的增强，都由真实数据暴露的需求驱动：

1. **数据源不止日志**：诊断报告是独立的 JSON 文件（`logs/diagnostics/`），不在 JSONL 流里，须单独解析并与事件流做交叉对账；
2. **需要「不必等阈值」的即时通道**：报告只在越过阈值时生成且带 10 分钟节流，用户说「现在就卡」时可能一份现场都没有 —— 增设 `--live`。

## 二、数据源与匹配口径

| 数据 | 路径 | 匹配口径 |
| --- | --- | --- |
| 告警事件流 | `<数据目录>/logs/main-YYYY-MM-DD.jsonl` | `scope === 'system.device'`，msg 为 `Device overload detected` / `Device overload recovered` / 采样失败 |
| 诊断结论事件 | 同上 | `scope === 'system.diag'`，msg 为 `high load diagnosis captured` |
| 诊断全量明细 | `<数据目录>/logs/diagnostics/diag-<ISO>.json` | 文件名 `diag-<YYYY-MM-DD>T<HH-MM-SS-mmm>Z.json` |
| 诊断人读结论 | 同目录同名 `.txt` | 随 JSON 成对生成 |

**报告文件名时间戳的还原口径**：主进程把 ISO 里的 `:` 与 `.` **都**替换成 `-`（`diag-2026-10-01T10-57-27-389Z.json`），还原时必须把毫秒分隔符也换回 `.`（`10:57:27:389` 不是合法 ISO，`Date.parse` 给 NaN）。扫描器以**报告自带 `at` 字段优先**、文件名解析兜底。

数据目录探测顺序与主进程 `dataDir.ts` 对齐：`data-path.json` 指针 → 默认目录 → dev 指针 → cwd；可 `--dir` 显式覆盖。

## 三、能力与实现

- **告警事件配对**：`detected ↔ recovered` 成对给出每次高负载的持续时长与峰值读数；窗口内未见 `recovered` 的标「进行中」（跨天分片或仍在高负载），**不凭空配成一次完整告警**。
- **阈值变更历史**：`detected` 事件自带当时的 `thresholdPercent` / `minDurationSec`，按值去重后列出变更点 —— 用户改过阈值后回看旧事件不会被当前值误导。
- **归因分布**：跨全部报告统计 `app-dominated` / `external-dominated` / `inconclusive` 占比，直接回答「最近这几次到底是不是本程序」。
- **外部占用者 TOP**：跨报告按**进程名**归并累计 CPU / 内存与实例出现次数，暴露「同一个元凶复发」（如孤儿进程满载空转、安全软件扫描）。
- **采样失败归类**：`cpu sample failed` 等单独成组，不混进告警配对。
- **纯只读**：不写任何文件、不执行 git 操作、不杀任何进程；`--live` 的临时 bundle 写在系统临时目录并自清。

参数：`--dir` / `--days N`（默认 14，与日志保留期一致）/ `--all` / `--json` / `--samples N` / `--live` / `--selftest`。

## 四、`--live` 现场诊断

不等阈值被越过，立刻跑一次「两次采样 + 归属判定」，复用主进程**同一份纯逻辑**（`src/main/system/processDiagnosis.ts`，esbuild 直接打包该源文件执行，与线上判定同源）。**不写任何文件。**

- **归属根自动锚定（`detectAppRoot`）**：优先找运行中的 `CyberSlots.exe` **主进程**（名为 `CyberSlots.exe` 且父进程不是另一个 `CyberSlots.exe` 的那个；多实例取常驻内存最大者）作为归属树根；应用没在跑时退回本进程树并**如实标注口径**。
  - 为什么必须自动锚定：探针跑在「终端 → node」链上，若把根锚在自己身上，CyberSlots 的全部进程会被算进「其余程序」——**恰好把用户的问题答反**。实测直接 root 在 `process.pid` 时，43 个应用进程全落在外部侧。
- **CPU 口径**：`diffUsage` 的输出**已是整机占比**（8 核吃满 1 核 = 12.5%），各进程之和即整机 CPU%，**不得再除以核数**（双重归一化会把 14.4% 压成 1.8%，进而算出「本程序侧占 628% CPU」这种荒谬份额）。

## 五、自检设计（`--selftest`）

18 项断言跑在**合成数据**上、走与真实扫描**同一条** `analyze` 路径。三条设计纪律：

1. **断言必须包住异常**：全部写成 thunk 并由 `runCheck` 捕获 —— 实现被改坏时「取值」本身就会抛（如告警数组为空后取下标），写成数组字面量会在第一条断言前整进程崩掉，输出里一个 `FAIL` 都没有（退出码虽非 0 但极易误读为「只是崩了」）；顶层另有兜底把准备阶段崩溃也打印成 `FAIL`。
2. **`--live` 打包入口纳入自检**：`live-entry.ts` 中转壳已删除，改为直接打包 `src/main/system/processDiagnosis.ts`（该模块在 `tsconfig.node.json` 的 `include` 内，受 `npm run typecheck` 覆盖）。自检仍保留一道「能打包 + 6 个导出齐全」的编译期守卫。
3. **负向用例与正向等重**：目录不存在须优雅降级（返回空结果而非 exit）、坏行须计入 `badLines`、只有 `detected` 无 `recovered` 须留作「进行中」。

## 六、SKILL.md 内置的两张速查表（用户诉求直答）

- **数据在哪**：告警事件流 / 诊断结论事件 / 诊断全量明细 / 诊断人读结论四行，含 scope 与文件名规则。
- **按钮在哪**：实时读数（桌面标题栏 ⚡ 胶囊点击弹面板 / 手机端延迟左侧胶囊点击弹抽屉）、阈值与持续时长（设置 → 通用 → 硬件高负载提醒）、打开日志目录（设置 → 存储 → 程序日志卡）、日志保留天数；并**如实标注诊断报告无独立按钮**（打开日志目录后进 `diagnostics/` 子文件夹）。

## 七、部署形态（项目级 agents skill）

落位 `.agents/skills/perf-diagnostics/`——本 harness 的项目级 skill 目录，每个 cyberslots 会话自动发现，零设置、零投影。frontmatter 只声明 `name` + `description`（不含 `command`），由关键词自动触发，与 `browser-computer-errors` 同档。`.claude/skills` 是指向 `.agents/skills` 的 symlink，两端同一份。

与设置页「扩展管理」的托管 skill（`userData/skills/<name>/` + skillProjector 投影到各引擎目录）是两条独立通道：后者服务于引擎会话内调用或 cron 定时执行。

## 八、已知盲区（skill 内如实告知）

- 主进程日志与诊断报告仅保留 14 天（`sweepOldShards` 自动清理，可在存储设置改）。
- 报告只在越过阈值时生成且带 10 分钟节流 + 单飞；阈值不越就没有报告，需要「现在就看」用 `--live`。
- 归属判定已覆盖三平台（Windows `Get-CimInstance Win32_Process` / macOS `ps -axo` / Linux `/proc/<pid>/{stat,statm,comm}`）；外部 `--live` 不猜 Electron 内部角色，只有应用内 `diag-*.json` 带 `roleSummary` 时才精确区分主进程/渲染/GPU/Utility。
- **不采集命令行**（引擎 CLI 的 argv 可能带 API Key/Token），故看不到启动参数，只能靠进程树 + 名字归因。
- 渲染层已有 `perf.renderer` scope、手机端有 `perf.mobile`（2026-12-08 起），面板 UI 自身崩溃仍记录在 renderer 日志的 `scope=ui.error`，不在性能时间线归因内。

## 九、验证

- `node .agents/skills/perf-diagnostics/scan.mjs --selftest`：**28 项全绿**（v2 增补三日志流聚合、六板块字段、`unmappedSignatures`、12-07 去标识夹具 97/58 回放、AppImage/多实例/fail-closed 等）。
- **可失败性自检（契约 203）**：六处逐条破坏确认转红 —— 告警配对逻辑（7 条红）、跨报告归并（2 条）、阈值去重（1 条）、报告文件名正则（4 条）、`--live` 入口路径（1 条）、入口导出名（1 条）；全部还原后复验绿。
- **真实数据实测**：14 天窗口扫出 15 个 `main-*.jsonl` + 8 份诊断报告；识别出 2 次已收尾告警（含一次持续 116 分钟）与 1 次进行中，阈值变更历史 90% → 50%，归因分布 4:4，外部占用者 TOP 榜正确点出反复出现的元凶。
- `--live` 端到端实测：自动锚定到应用主进程（43 进程归属本程序侧），输出份额与判定。
- `--json` / `--live --json` / `--dir` 三种模式与退出码（正常 0 / 目录不存在 1 / 自检失败 1）验证通过。
- `npm run typecheck`（Node + Web + Mobile + 四道 AST 守卫）零错误；`npm run scope:check` 通过。

## 十、2026-12-08 v2 升级：三端日志全栈融合 · 六板块与事故时间线 · 三平台 `--live`（契约 785）

**背景**：v1 只认 `system.device` / `system.diag` 与 `diag-*.json`。2026-12-07 本机主日志已出现 97 次慢/大快照与 58 次常驻升高，skill 仍报「无应用性能事件」；`--live` 对非 Windows 硬拒；`scenarioOf()` 对未知签名静默回落 `perf-diagnostics-timeline`，线上新退化无法进入闭环。

**落地**：

- **分析逻辑下沉 TS（受 `typecheck` 覆盖）** —— 新增 `src/main/system/perfLogAnalysis.ts`（+ 单测），承载多日志流解析、窗口首/末对比趋势、复发签名 TOP 与 ±2 分钟事故时间线归因纯逻辑，复用 `@shared/perfBudgets` 常量；`scan.mjs` 仍以 esbuild 打包源文件方式加载 `processDiagnosis.ts` / `perfLogAnalysis.ts` / `perfBudgets.ts`，自身只负责文件读取、平台采集与 CLI 呈现，保持纯只读（`--live` 临时 bundle 落 `os.tmpdir` 并自清）。
- **三流融合与六板块** —— 同时扫描 `main-*.jsonl`、`renderer-*.jsonl`、`mobile-*.jsonl` 与 `logs/diagnostics/diag-*.json`，输出：整机高负载与进程归属、主进程健康与崩溃（`perf.main` + `app.window` 的 `render-process-gone`/`unresponsive`）、热路径慢操作与复发签名 TOP（`perf.ipc`/`perf.store`/`remote`/算价）、渲染与移动端卡顿（`perf.renderer`/`perf.mobile`）、±2 分钟事故因果时间线（结构化归因标签 + 证据等级 + 契约/避坑映射）、数据窗口与盲区自陈。新增 `--stream main|renderer|mobile`、`--since 30m/2h/24h/7d`、`--session`、`--app-only`、`--top N`；`--json` 既有顶层键只增不改。
- **未映射签名显式暴露** —— `scenarioOf()` 对未知性能签名返回 `'unmapped'`，`--json` 增量输出 `unmappedSignatures`，终端单列板块；`health-report.mjs` 对 30 天内 ≥2 次的未映射签名标红，要求回补静态规则、元不变量或包络场景。
- **三平台 `--live` 与诚实拆解** —— 解除非 Windows 硬拒：Windows 走 `Win32_Process`、macOS 复用 `parseDarwinPsRows` + `/bin/ps`、Linux 复用 `/proc` 原生采集（不读命令行）；进程内部拆解双口径——应用内 `diag-*.json` 带 `roleSummary` 时展示精确 Electron 角色，外部 `--live` 仅按进程树同名/异名诚实分组，找不到根或采样异常 fail-closed 为 `inconclusive`。
- **CI 自检与真实日志夹具** —— `scan.mjs --selftest` 扩到 28 项（三流聚合、旧新事件兼容、打包导出/op 对齐、三平台进程解析与 `detectAppRoot`（AppImage/多实例/未运行 fail-closed）、±2 分钟归因与证据等级、坏行/非法目录降级、`test/fixtures/perf/2026-12-07-deidentified.jsonl` 回放必须检出 97 次慢/大快照与 58 次常驻升高）；`run-gates.mjs` 的 `ci-static` 登记 `perf-diagnostics:selftest`。`SKILL.md` 同步参数表、六板块与证据等级解读、三平台 `--live` 说明，删除「仅 Windows」「渲染层无性能 scope」等过期口径。

**验证**：`node .agents/skills/perf-diagnostics/scan.mjs --selftest` → 28 项全绿（含 12-07 夹具 97/58 回放与 `unmappedSignatures` 检出）；`node scripts/health-report.mjs --selftest`、`node scripts/run-gates.mjs ci-static` 中的 `perf-diagnostics:selftest` 通过。按契约 417 **未跑全量**；Linux 宿主 `--live` 与真实 `userData/logs` 的 `--since 24h` 现场读数**待用户实测**。
