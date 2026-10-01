---
name: perf-diagnostics
description: 汇总扫描 CyberSlots 硬件性能诊断数据 —— CPU/内存高负载告警事件流、全机进程归属诊断报告（是本程序还是外部程序在吃资源），并支持 --live 现场直接跑一次归属判定，不必等阈值被越过。当用户要查看、分析、统计电脑卡顿/高负载/CPU 占满/内存占满、想知道是谁在吃资源、或需要打开日志与诊断报告时使用。
---

# 硬件性能诊断扫描

## 何时使用

用户问「电脑为什么这么卡」「CPU/内存又满了」「是不是本程序的问题」「上次那个告警什么时候触发的」
「去哪看诊断数据」，或需要打开日志 / 诊断报告目录时。本 skill **纯只读**：不写任何文件、
不改任何代码、不杀任何进程（`--live` 的临时 bundle 写在系统临时目录并自清）。

## 怎么跑

扫描脚本 `scan.mjs` 与本 SKILL.md 同目录。先确定本 skill 目录的绝对路径
（即你读到的这份 SKILL.md 所在目录），再执行：

    node <本skill目录>/scan.mjs [选项]

| 参数 | 说明 |
| --- | --- |
| `--dir <数据目录>` | 显式指定数据目录（不是 logs 目录；两者都接受）；缺省自动探测 |
| `--days N` | 只扫最近 N 天（默认 14，与日志保留期一致） |
| `--all` | 扫描保留期内全部日志与报告 |
| `--json` | 输出结构化 JSON；缺省输出人读汇总 |
| `--samples N` | 明细区保留的最近条数（默认 3） |
| `--live` | **现场诊断**：立刻跑一次两次采样 + 归属判定，不等阈值被越过 |
| `--selftest` | 用合成数据自检分析逻辑（改脚本后必跑） |

数据目录自动探测顺序（与主进程 `dataDir.ts` 对齐）：

1. `%APPDATA%/CyberSlots/data-path.json` 指针文件（打包版切换过数据目录时）
2. `%APPDATA%/CyberSlots`（默认数据目录）
3. 当前工作目录旁的 `.data-path.json` 指针（开发态）
4. 当前工作目录

## 数据在哪（照此回答用户「去哪找」）

| 数据 | 路径 | 内容 |
| --- | --- | --- |
| **告警事件流** | `<数据目录>/logs/main-YYYY-MM-DD.jsonl`，scope `system.device` | `Device overload detected`（带 `cpu` / `mem` / `duration` / **`thresholdPercent`** / `minDurationSec`）、`Device overload recovered`、采样失败 warn |
| **诊断结论事件** | 同上，scope `system.diag` | `high load diagnosis captured`（`verdict` + 两侧进程数与占用 + 报告文件绝对路径） |
| **诊断全量明细** | `<数据目录>/logs/diagnostics/diag-<ISO 时间戳>.json` | 逐进程表（本程序侧 / 外部），单份约 30–45 KB |
| **诊断人读结论** | 同目录同名 `.txt` | 三行：判据 / 本程序侧 / 其余程序 |

`diag-*.json` 关键字段：

    at, cpuPercent, memoryPercent, thresholdPercent, cpuCores, rootPid
    app:      { count, cpuPercent, memoryBytes, processes: [...] }   ← 本程序侧（含引擎 CLI / 终端子进程）
    external: { count, cpuPercent, memoryBytes, processes: [...] }   ← 其余程序
    verdict:  'app-dominated' | 'external-dominated' | 'inconclusive'
    reason:   人可读判据（如「本程序侧占整机遇用资源的 11% CPU / 54% 内存」）

## 界面按钮在哪（照此回答用户「在哪点」）

| 功能 | 桌面端 | 手机端 |
| --- | --- | --- |
| 实时 CPU/内存读数 | 标题栏 ⚡ 胶囊（铃铛左侧）→ **点击**弹详情面板 | 延迟指示器**左侧**的 ⚡ 胶囊（会话页输入框下方 / 首页底栏）→ 点击弹贴底抽屉 |
| 阈值与持续时长 | 设置 → 通用 → 「硬件高负载提醒」 | 设置 → 通用 → 同名两项 |
| 打开日志目录 | 设置 → 存储 → 程序日志卡 → 「打开日志目录」 | 无 |
| 日志保留天数 | 同上卡（1–365，默认 14） | 无 |
| **诊断报告目录** | **无独立按钮** —— 打开日志目录后进 `diagnostics/` 子文件夹 | 无 |

## 输出解读

- **高负载事件**：`detected ↔ recovered` 配对给出持续时长与峰值；未配对的标「进行中」。
  事件自带当时的 `thresholdPercent`，连续事件的阈值变化会被列成**阈值变更历史**。
- **归属结论**：份额（本程序侧 ÷ 全机已用）**≥50% 判 `app-dominated`**，否则明确判
  `external-dominated`；两侧样本都不显著（刚越线那一瞬）才判 `inconclusive`。
- **外部占用者 TOP**：跨全部报告按**进程名**归并累计 CPU / 内存与出现次数。
  **同一名字反复出现 = 同一个元凶复发**（典型：孤儿进程满载空转、安全软件扫描）。
- **采样失败**：单独归类，不混进告警配对。

## 现场诊断（`--live`）

不等阈值被越过，立刻量一次当前现场。复用主进程**同一份纯逻辑**
（`src/main/system/processDiagnosis.ts`，经 esbuild 直接打包该源文件执行，与线上判定同源），
输出与报告同格式的结论文本。**不写任何文件。**

     node <本skill目录>/scan.mjs --live
     node <本skill目录>/scan.mjs --live --json    # 结构化输出

**归属根自动锚定**：优先找运行中的 `CyberSlots.exe` 主进程（父进程不是另一个
CyberSlots 进程的那个）作为归属树根；应用没在跑时退回本进程树，并在输出里**如实
标注口径**。这一点很关键 —— 探针自己跑在「终端 → node」链上，若锚在自己身上，
CyberSlots 的进程会被全算进「其余程序」，恰好把问题答反。

适用：用户说「现在就卡」但阈值没到 / 想立刻确认是否本程序。需在仓库内执行
（esbuild 是仓库依赖）。

## 判据（脚本已内置，供理解输出）

- 告警事件：`scope === 'system.device'` 且 msg 为 `Device overload detected` / `recovered`。
- 诊断事件：`scope === 'system.diag'` 且 msg 为 `high load diagnosis captured`。
- 报告：`logs/diagnostics/diag-<ISO>.json`，文件名时间戳解析为 UTC 时刻。

## 改这个 skill 时

`scan.mjs` 不属任何 tsconfig 的 include，改坏不会被 `npm run typecheck` 拦住 ——
**改完必须跑 `--selftest`**（18 项，含可失败性设计）。分析逻辑与判定口径尽量放进
`src/main/system/processDiagnosis.ts`（受 typecheck 覆盖），`scan.mjs` 只做采集与呈现。

## 盲区（如实告知用户）

- **主进程日志仅保留 14 天**（`sweepOldShards` 自动清理，可在存储设置改），更早的查不到；
  诊断报告随同一保留期清理。
- **报告只在越过阈值时生成**，且带 **10 分钟节流 + 单飞** —— 阈值不越就没有报告，这是设计不是缺陷。
  需要「现在就看」用 `--live`。
- **归属判定仅 Windows**（`Get-CimInstance Win32_Process` 提供父子关系）。
- **不采集命令行**（引擎 CLI 的 argv 可能带 API Key/Token，日志契约明令凭据永不落盘），
  故看不到启动参数，只能靠**进程树 + 名字**归因。
- 渲染层无性能专属 scope；面板 UI 自身崩溃记录在 renderer 日志的 `scope=ui.error`，不在本扫描范围。
