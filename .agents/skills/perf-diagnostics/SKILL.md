---
name: perf-diagnostics
description: 汇总扫描 CyberSlots 三端性能日志与诊断报告 —— 整机高负载及进程归属、主进程 Event Loop/V8/进程画像、慢 IPC/RPC/存储/算价、桌面与手机卡顿、事故时间线；支持三平台 --live 现场诊断。当用户排查卡顿、高负载、内存膨胀、进程膨胀、慢操作或需要查看日志证据时使用。
---

# 全栈性能诊断扫描

本 skill **纯只读**：不写业务目录、不改状态、不杀进程。只有 `--live` 会在 `os.tmpdir()` 生成临时 esbuild bundle，并在结束后删除。分析真源位于受 `typecheck` 覆盖的 `src/main/system/{processDiagnosis,perfLogAnalysis}.ts` 与 `src/shared/perfBudgets.ts`，`scan.mjs` 只负责读取、平台采集和呈现。

## 怎么跑

    node <本skill目录>/scan.mjs [选项]

| 参数 | 说明 |
| --- | --- |
| `--dir <数据目录>` | 指定数据目录或其中的 `logs` 目录；缺省自动探测 |
| `--days N` | 只扫最近 N 天（默认 14） |
| `--all` | 扫描保留期内全部日志与报告 |
| `--since <跨度>` | 再按事件时刻过滤，如 `30m` / `2h` / `24h` / `7d` |
| `--stream main\|renderer\|mobile` | 只扫一条日志流，缺省三流融合 |
| `--session <id>` | 只分析带该 `sessionId` 的事件 |
| `--app-only` | 排除整机硬件事件，只看应用性能事件 |
| `--top N` | 复发签名保留前 N 项（默认 10，最大 100） |
| `--json` | 结构化输出；既有顶层键保持不变，新板块只做增量 |
| `--samples N` | 硬件明细区保留最近条数（默认 3） |
| `--live` | 现场执行两次进程采样和归属判定 |
| `--selftest` | 合成数据、真实形态夹具、打包导出与跨平台判据自检 |

自动探测与旧版一致：平台用户数据目录的 `data-path.json` 指针、默认 `CyberSlots` 目录、仓库旁 `.data-path.json`、当前目录。显式 `--dir` 不存在时直接报错；日志读取失败和坏行会进入盲区自陈。

## 数据在哪

| 数据 | 路径 / scope |
| --- | --- |
| 主进程日志 | `<数据目录>/logs/main-YYYY-MM-DD.jsonl` |
| 桌面渲染日志 | 同目录 `renderer-YYYY-MM-DD.jsonl` |
| 手机日志 | 同目录 `mobile-YYYY-MM-DD.jsonl` |
| 整机硬件告警 | `system.device` / `system.diag` |
| 主进程健康 | `perf.main`、`app.window` |
| 慢 IPC / 存储 / 算价 | `perf.ipc`、`perf.store`、`messageStore`、`remote` |
| 桌面卡顿 | `perf.renderer` |
| 手机慢加载 | `perf.mobile`、既有 `perf.refreshAll`、`mobile.boot` |
| 诊断报告 | `<数据目录>/logs/diagnostics/diag-*.json` 与同名 `.txt` |

`diag-*.json` 原有字段仍为：

    at, cpuPercent, memoryPercent, thresholdPercent, cpuCores, rootPid
    app:      { count, cpuPercent, memoryBytes, processes: [...] }
    external: { count, cpuPercent, memoryBytes, processes: [...] }
    verdict:  'app-dominated' | 'external-dominated' | 'inconclusive'
    reason:   人可读判据

主进程内新报告可附加 `roleSummary`，来源只能是 `app.getAppMetrics()` 的精确 pid/type 映射。外部 `--live` 和没有该字段的历史报告**不会猜 Electron 内部角色**。

## 六大输出板块

1. **整机高负载与进程归属**：兼容 `system.device` 告警配对、阈值历史、`system.diag` 与报告，汇总外部占用者 TOP。
2. **主进程健康与崩溃**：Event Loop max/p95、`heapUsedMb`、`largeObjectMb`、堆首末窗变化与斜率、应用进程峰值，以及 `app.window` 的 renderer gone/unresponsive。
3. **热路径慢操作与复发签名 TOP**：慢 IPC/RPC、限流/背压、慢/大快照、常驻升高、冷加载与算价；展示次数、p50/p95/max、最大字节和回归场景。`snapshot written (slow or large)` 与 `resident stats elevated` 分开计数。已知性能事件映射到具体回归场景；无法映射的新签名进入 `unmappedSignatures`（人读“未映射性能签名”区及 `--json` 同名增量键），不再静默伪装成通用时间线。持续出现的未映射签名必须补入静态规则、元不变量或包络场景。
4. **渲染层与移动端卡顿**：`renderer jank`、`session switch slow`、`projector storm`、`resident thrash`、强制重水合，以及手机 `refreshAll`、切会话和启动事件。
5. **事故因果关联时间线**：按 ±2 分钟及 `sessionId` 聚类，不依赖整机 90% 告警是否触发。
6. **数据窗口与盲区自陈**：各端文件数、首末事件、事件数、坏行、过滤条件与未覆盖盲区。

### 归因标签与证据等级

标签包括：

- `v8-heap-oom-risk`
- `main-thread-block`
- `renderer-jank`
- `ipc-or-rpc-slow`
- `process-bloat`
- `external-cpu-pressure`
- `inconclusive`

`high / medium / low` 表示证据强弱，不把单一指标包装成确定因果：

- `high`：多个直接信号相互印证，如明确 Event Loop stall + 高 V8/large-object 读数 + 同窗慢操作。
- `medium`：有应用内直接异常，但缺少跨层或重复证据。
- `low`：只有弱信号/未配对信号，结论应保留。

提示映射：`largeObjectMb` 激增核查 BP-ENG-042 / 契约 778；高频重水合核查契约 686 / 757；快照写放大核查契约 719 / 720；进程膨胀核查契约 758。它们是排查入口，不是自动定罪。

## 三平台 `--live`

    node <本skill目录>/scan.mjs --live
    node <本skill目录>/scan.mjs --live --json

- Windows：`Win32_Process`，只取 pid/ppid/name/working set/CPU ticks。
- macOS：`/bin/ps` + 主进程同源 `parseDarwinPsRows`。
- Linux：原生 `/proc/<pid>/{stat,statm,comm,exe}`，不启动子进程，不读 `cmdline`；短命进程与权限竞态降级，可执行名剥除 ` (deleted)`。

归属根识别兼容 `CyberSlots.exe` / `CyberSlots` / `cyberslots`、macOS Helper 与 Linux AppImage。多实例取最大常驻内存的可验证根。找不到根或采样失败时 fail-closed 为 `inconclusive`，不把探针自身树冒充应用树。

外部现场只输出这些诚实分组：主进程根、同名应用子进程、异名后代引擎/终端进程、外部进程。读取含 `roleSummary` 的应用内报告时，才可展示主进程 / 渲染 / GPU / Utility 精确角色。

所有平台都**不采集命令行**，避免引擎参数中的密钥落盘。`--json` 的 `live`、`elapsedMs`、`report` 保持兼容，新增 `attribution` 与 `processGrouping`。

## 界面入口

| 功能 | 桌面端 | 手机端 |
| --- | --- | --- |
| 实时 CPU/内存 | 标题栏 ⚡ → 点击详情 | 延迟指示器左侧 ⚡ → 点击抽屉 |
| 阈值与持续时长 | 设置 → 通用 → 硬件高负载提醒 | 设置 → 通用 → 同名项 |
| 打开日志目录 | 设置 → 存储 → 程序日志 → 打开日志目录 | 无 |
| 诊断报告 | 日志目录下 `diagnostics/` | 无 |

## 改这个 skill 时

必须运行：

    node <本skill目录>/scan.mjs --selftest
    npx vitest run src/main/system/perfLogAnalysis.test.ts src/main/system/processDiagnosis.test.ts src/main/system/diagnostics.test.ts

自检覆盖三流聚合、旧新事件兼容、预算 op 与打包导出对齐、±2 分钟时间线与证据等级、三平台解析、AppImage/多实例/fail-closed、坏行/非法目录，以及去标识化 `test/fixtures/perf/2026-12-07-deidentified.jsonl`：必须准确检出 97 次慢/大快照、58 次常驻升高及 stringify/write 阶段峰值。CI 由 `perf-diagnostics:selftest` 守护，不依赖固定自检条数。

## 盲区

- 日志默认保留 14 天（设置可改），诊断报告同期清理，更早的历史不可恢复。
- 硬件阈值报告有 10 分钟节流与单飞；应用内压力也能触发，但外部只能看到已落盘报告。
- 外部探针无法获得 `app.getAppMetrics()`，因此 Electron 内部角色不可知时一律如实标注。
- 时间线是证据关联，不等于证明根因；缺失 `sessionId` 的事件只能按时间邻近关联。
