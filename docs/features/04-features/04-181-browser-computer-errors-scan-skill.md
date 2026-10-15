# 4.181 browser/computer 工具层错误扫描 skill（browser-computer-errors）

> 2026-09-13 落地：针对用户诉求「内置浏览器（browser use）与电脑控制（computer use）的报错能否统一归一查看、集中处理」，以**读时归一**思路落地的项目级 agents skill——不改一行业务代码，把分散在每日主进程日志里的两个工具服务层报错聚合去重输出，成为统一排查入口。此前 04-163（2026-09-12）的稳定性加固正是基于本 skill 的扫描成果定位的高频异常。

- **关联文档**：[04-163-browser-and-computer-stability-and-watchdog.md](04-163-browser-and-computer-stability-and-watchdog.md)（基于本 skill 扫描成果落地的稳定性加固）、[04-32-computer-use.md](04-32-computer-use.md)（computer use 工具层）、[04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md)（内置浏览器）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **涉及文件**：`.agents/skills/browser-computer-errors/SKILL.md`（skill 指引）、`.agents/skills/browser-computer-errors/scan.mjs`（纯只读扫描器，零依赖、node 直接跑）。

---

## 一、背景与设计取舍

用户问：两个模块出错有没有专门归一的位置记录日志，而非分散在各个对话/日志里？调研结论：报错全部落在 `userData/logs/main-YYYY-MM-DD.jsonl`，仅靠 scope 区分、与主进程其他日志混流，且按天切分 + 14 天清理后难回溯。

两条路线：**写时归一**（仿 compat-audit 独立落盘通道 + 两个 `execute()` 错误分支单点写入）vs **读时归一**（固化扫描配方为 skill，聚合既有结构化日志）。用户决策选读时归一：日志本已落盘且结构化（JSONL），专属通道的价值在「写时归一」，对「统一查看、集中处理」这个目标读时归一等价且零代码改动、当天可落地。

## 二、匹配配方（扫描口径）

日志行格式 `{ts, level, scope, msg, data, err}`。命中规则固化在 `scan.mjs`：

1. **模块日志**：`scope ∈ {browser, browser.host, computer, computer.host}` 且（`level ∈ {warn, error}` **或** `data.ok === false`）。后者是防漏关键——两个服务层的工具执行失败统一记 **info 级**（`log.info(scope, 'tool executed', { tool, ok:false, error })`），只筛 `level=error` 会漏掉绝大多数失败。
2. **ipc 逃逸**：`scope === 'ipc'` 且 `level === 'error'` 且 `channel` 以 `browser:` / `computer:` 开头——设置页/面板 IPC handler 抛错由 `src/main/ipc.ts` 统一包装记录，scope 不在四模块内，纯 scope 过滤会漏。

## 三、能力与实现

- **输出**：按 5 组分组（browser 工具层 / 受管 Chrome 生命周期 / computer 工具层 / 桌面侧车生命周期 / ipc 逃逸），组内按「错误签名」去重聚合计数（引号串/数字归一化防每条唯一导致去重失效），每类带首末时间 + 最近样本（时间、工具名、错误文本）。
- **数据目录自动探测**（与主进程 `dataDir.ts` 对齐，userData 根按平台分流）：`<userData根>/CyberSlots/data-path.json` 指针 → 默认目录 logs → cwd 旁 `.data-path.json` dev 指针 → `cwd/logs`；userData 根：Windows `%APPDATA%` / Linux `$XDG_CONFIG_HOME`（缺省 `~/.config`）/ macOS `~/Library/Application Support`；也可 `--dir` 显式指定。
- **参数**：`--dir <目录>` / `--days N`（默认 7）/ `--all`（保留期内全部）/ `--json`（结构化输出）/ `--samples N`（默认 3）。
- **纯只读**：不写任何文件、不执行 git 操作；SKILL.md 内置「何时使用 / 怎么跑 / 输出解读 / 盲区告知」完整指引。

## 四、部署形态（项目级 agents skill）

- 落位 `.agents/skills/browser-computer-errors/`——本 harness 的**项目级 skill 目录**（与 commit / doc / doc-and-commit 同级），每个 cyberslots 会话自动发现，零设置、零投影。
- 与设置页「扩展管理」的托管 skill（`userData/skills/<name>/` + skillProjector 投影到各引擎目录）是**两条独立通道**：后者服务于 codex/kimi/claude 等**引擎会话**内 `/browser-computer-errors` 调用或 cron 定时执行。本项目 agents 持有即可用，不需要安装投影。
- 引擎会话要调用时，再经设置页安装 + 勾选目标引擎投影（symlink 优先 copy 回退、只增不覆盖，无副作用）。

## 五、已知盲区（skill 内如实告知）

- 主进程日志仅保留 14 天（`sweepOldShards` 按天清理），更早的查不到；需要长期回溯时另行归档 logs 目录。
- 部分校验类失败只作为工具返回值返回给引擎，可能未落日志（读时聚合救不了没写的行）。
- 渲染层无 browser/computer 专属 scope；面板 UI 自身崩溃记录在 renderer 日志的 `scope=ui.error`，不在扫描范围。

## 六、验证

- `node --check scan.mjs` 语法校验通过。
- 真实日志实测（7 天窗口）：命中 88 条——browser 66 条 11 类 / computer 21 条 11 类；Top 错误：`cdp app attach failed: connect over CDP` ×43（browser.host 集中爆发）、内置浏览器视图不可见等待超时 ×11、computer activate 找不到目标窗口 ×9、CDP 接管失败（疑似单实例锁）×3。
- `--days 2`（87 条/3 文件）、`--json` 结构化输出、`--dir` 错误路径报错均验证通过，中文输出无损。
- 迁入 `.agents/skills/` 后从新路径实跑 `--days 2` 复验：3 个日志文件、87 条命中，路径无关可用性确认。

## 七、2026-10-15 平台自适应收口（Linux/macOS 数据目录探测 · 侧车称谓去 Windows 化）

- **问题（功能设计遗漏：探测只按 Windows 路径规划）**：自动探测只探 `%APPDATA%`——Linux 上会落到 cwd 旁的 dev `logs/`（实测 0 命中、给出误导性的「窗口内无报错命中」），真实数据在 `~/.config/CyberSlots/logs` 却扫不到；输出分组名「C# 侧车生命周期」在 Linux Python 侧车落地（§4.32）后也已过时。
- **落地**：`scan.mjs` 的 `resolveLogsDir()` userData 根按平台分流（Windows `%APPDATA%` / Linux `$XDG_CONFIG_HOME`（缺省 `~/.config`）/ macOS `~/Library/Application Support`），Windows 行为不变；探测失败提示点名已探测路径。分组名改「桌面侧车生命周期」（`scan.mjs` 的 `GROUP_LABEL` 与 `SKILL.md` 同步，SKILL.md 探测顺序说明一并更新）。
- **验证**：从 `/tmp` 裸跑 `node <skill目录>/scan.mjs --days 3`（排除 cwd 兜底干扰）自动命中 `~/.config/CyberSlots/logs`，输出正常。
