# CyberSlots 日志系统

> 目标：**本程序的行为全量留痕，引擎的行为归引擎**。调用引擎时由引擎执行
> 产生的日志（CLI 自己的 log 文件、stdout 正文）落在引擎侧不进本系统；
> 属于本程序的内容（生命周期、spawn/exit、协议异常摘要、持久化失败、
> 关键用户操作）一律落本程序日志。

## 1. 存储结构

日志根目录：`userData/logs/`（默认 `%APPDATA%\CyberSlots/logs/`）

| 文件 | 内容 | 写入方 |
|---|---|---|
| `main-YYYY-MM-DD.jsonl` | 主进程日志（按天切分） | 主进程 `log` |
| `renderer-YYYY-MM-DD.jsonl` | 渲染进程日志（同格式） | 渲染 `rlog` → IPC 转发主进程落盘 |
| `mobile-YYYY-MM-DD.jsonl` | 手机端 PWA 日志（同格式） | 手机 `mlog`/`bootTrace` → RPC `device.logs` 转发主进程落盘 |
| `compat-audit.jsonl` | 引擎兼容性审计样本库（未知事件/被拒方法/解析失败的原始报文） | compatAudit（独立通道，生命周期独立） |

保留策略：`main-`/`renderer-`/`mobile-` 分片保留 **14 天**（默认，可在存储设置「日志保留时长」改，1–365 天，settings.logRetentionDays），启动与设置变更时自动清理过期分片（只删 `main-`/`renderer-`/`mobile-YYYY-MM-DD.jsonl` 全匹配白名单 + 日期严格小于阈值 + 仅普通文件，目录/符号链接跳过）；
**新增日志流时必须同步扩这条白名单正则**，漏改不会报任何错，只会让该流分片永不清理、无限增长。
`compat-audit.jsonl` 不参与清理（审计样本库，指纹限量写入，体积受控）。

## 2. 行格式（JSONL，每行一条）

```json
{
  "ts": "2026-07-31T21:03:11.456+08:00",
  "level": "info",
  "scope": "session",
  "msg": "prompt turn completed",
  "data": { "sessionId": "…", "ms": 8421 },
  "err": { "name": "Error", "message": "…", "stack": "…", "code": "ENOENT" }
}
```

- `ts`：本地时区 ISO（带偏移），肉眼友好且可机读。
- `level`：`debug` / `info` / `warn` / `error`。
- `scope`：分层域（见 §4）。
- `data`：结构化上下文，**只放摘要**（id、耗时、计数、路径），
  不放正文/payload（超 4KB 结构化降级；敏感字段名 key/token/secret/
  password/authorization/credential 递归打码 `<redacted>`）。
- `runId` / `runGeneration`：Harness 当前运行与写租约代次（仅测试实例注入，供同分片多 run 精确切片）。
- `dataTruncated` / `dataTruncatedChars`：data 超预算时保留合法 JSON 骨架并标记截断及降级后的实际字符数，绝不对 JSON 文本直接切片。
- `logId`：移动端日志条目 ID；`device.logs` 回传 `logIds`（实际写入 ID 集合）与分类计数，未确认条目保留在客户端队列补发。
- `err`：错误对象（仅 warn/error 需要时附）。

## 3. 级别约定

| 级别 | 用途 | 落盘 |
|---|---|---|
| `debug` | 高频细节（ai-server stdout 等） | 默认不落盘；`CS_LOG_LEVEL=debug` 环境变量开启 |
| `info` | 关键生命周期：启动、会话创建/关闭、引擎 spawn/ready、赛马阶段流转、定时任务触发/完成 | ✔ |
| `warn` | 降级/重试/意外退出但可继续（KAP 降级 ACP、引擎进程意外退出、配额查询失败） | ✔ |
| `error` | 失败：IPC handler 抛错、持久化失败、spawn 失败、未捕获异常 | ✔ |

写盘是同步 `appendFileSync` —— **崩溃前不丢日志**优先于极致性能；
调用侧必须自律：只记摘要，`text.delta` 等事件流**禁止**入日志。

## 4. scope 速查

| scope | 覆盖 |
|---|---|
| `app.startup` / `app.shutdown` / `app.window` / `app.error` | 启动流程、单例锁、孤儿清理、窗口、退出清理、主进程未捕获异常 |
| `session` | 会话创建/prompt 回合（含耗时）/分叉/关闭/删除、引擎事件错误、持久化 |
| `engine.codex` / `engine.kimi` / `engine.omp` / `engine.claude` / `engine.dsh` / `engine.pi` | 引擎进程 spawn（命令行摘要）/意外退出（含 stderr 尾部）/spawn 失败/KAP WS 重连 |
| `host.opencode` / `host.kap` | 共享 server 进程 spawn/ready/exit |
| `browser` / `browser.host` | browser use 工具服务：工具调用的摘要审计（动作类型/目标选择器或坐标/耗时/成功否——截图、页面 DOM、输入文本内容**绝不落盘**）、受管 Chrome spawn/就绪/退出、MCP 注册与降级 |
| `proxy.codex` / `proxy.kimi` | 内置 ai-server 路由前端（本程序 utilityProcess 组件） |
| `race` | 赛马创建/阶段流转/用户动作/阶段链失败 |
| `cron` | 定时任务触发/完成/失败/持久化 |
| `fs` / `settings` / `quota` / `titlegen` / `terminal` / `ipc` / `compat` / `log` | 文件操作、配置读写、供应商配额、标题生成、内嵌终端、IPC 错误、兼容性审计、日志系统自身 |
| `changes` | 变更跟踪台账（影子 git init 失败 → 回退能力失效、台账落盘失败/损坏） |
| `mobile.boot` | 手机端启动面包屑结论（闪退归因，落 `main-` 流：`mobile boot verdict`） |
| `perf.main` | 主进程 Event Loop lag/ELU、V8 old/large-object space、Electron 进程数与内存/CPU；30s 内部采样，5 分钟窗口摘要，压力告警触发既有诊断抓拍 |
| `perf.ipc` | 统一 IPC 边界耗时、分通道窗口统计与慢调用（入参仅复用 `summarizeIpcArgs` 摘要） |
| `perf.store` | 异步冷加载、侧车标记、淘汰抖动与慢算价；既有 `messageStore` 快照/常驻日志保持原口径 |
| 渲染侧：`perf.renderer` | longtask/rAF 掉帧、切会话、projector storm、强制重水合与常驻抖动；仅可见页采样，空闲无窗口日志 |
| 手机侧：`perf.mobile` | `refreshAll` 与切会话慢加载；仅越阈 `warn`，按 op ≥60s 节流，无常态 `info` 网络上报 |
| 渲染侧：`app` / `chat` / `race` / `ui.error` | 启动、关键 IPC 调用失败、全局未捕获异常、ErrorBoundary |
| 手机侧：`ui.error` / `app` / `conn` … | 全局未捕获异常、ErrorBoundary、关键连接事件（落 `mobile-` 流） |

## 5. 代码入口

主进程（任意模块直接 import，无需穿参）：

```ts
import { log } from '../log/logger'; // 深度按实际路径

log.info('session', 'session created', { sessionId, engine });
log.warn('engine.kimi', 'KAP unavailable, falling back to ACP', { detail });
log.error('fs', 'import failed', { src }, err);
```

渲染进程：

```ts
import { rlog } from '../log/logger';

rlog.info('chat', 'session delete requested', { sessionId });
rlog.error('chat', 'sessionPrompt ipc failed', { sessionId }, err);
```

- 渲染日志 600ms 节流批量转发（`log:write` IPC，fire-and-forget），
  `error` 级立即冲刷，页面隐藏/关闭前自动冲刷。
- 手机端（PWA）走 RPC 而非 IPC，三处差异都是手机端特有约束：
  ```ts
  import { mlog } from './log/logger';   // mobile/src/log/logger.ts
  mlog.warn('ui.error', 'unhandled rejection', { source }, err);
  ```
  ① **仅 `warn`/`error` 上网络**（纯 info/debug 进 console 不占流量）；
  ② `error` 级冲刷带 500ms 门控 —— 连发 error 会撞桌面限流
  （`RATE_BURST=90` / `RATE_OVER_LIMIT_CLOSE=50`）把连接打死；
  ③ 上报出口（sink）由 `remoteStore` 在**连接 ready 时**注入，
  sink 未注册前 `flush()` **保留缓冲不清空**（否则首屏日志被静默丢弃）。
- 所有 IPC handler 已被 `src/main/ipc.ts` 的统一 `handle()` 包装：
  handler 抛错自动记 `error` 日志（含通道名 + 参数摘要），**不需要**
  在 handler 内重复记同一个错误。
- 全局兜底：主进程 `uncaughtException`/`unhandledRejection`、渲染
  `window.onerror`/`unhandledrejection`、React ErrorBoundary 全部入网。

## 6. 边界：什么记、什么不记

| 内容 | 去向 |
|---|---|
| 引擎 CLI 自己的日志文件/滚动日志 | 引擎侧（不动） |
| 引擎 stdout 正文/协议消息流 | **不进本日志**（属引擎执行内容；事件流经 EngineEvent 进 UI） |
| 引擎进程 spawn 命令行摘要（脱敏）、exit code、意外退出时的 stderr 尾部摘录 | 本日志 `engine.*`（排障现场） |
| 未知协议事件/被拒方法/解析失败的原始报文样本 | `compat-audit.jsonl`（审计通道，非运行日志） |
| browser/computer 工具的截图、页面 DOM、页面正文、输入文本内容 | **任何地方都不落盘**（截图仅存内存直供面板/审批卡；日志只记 `browser` scope 摘要；compat-audit 不混用） |
| 密钥/token | 任何地方都不出现（`data` 递归打码 + env 注入不落日志） |

## 7. 查看方式

- 设置 → 引擎总览页底部「程序日志」卡：显示日志目录，一键打开文件夹。
- 反馈问题：附上当天的 `main-*.jsonl`、`renderer-*.jsonl` 与 `mobile-*.jsonl`。
- 排查引擎协议漂移：设置页「引擎兼容性诊断」卡 + `compat-audit.jsonl`。
- 排查手机端「打开就闪退」：搜 `main-*.jsonl` 的 `mobile boot verdict`
  （闪退面包屑结论，见 §9）。

## 8. 新增日志 checklist

1. 选对 scope（§4），新增子域沿用 `域.子域` 分层。
2. `data` 只放摘要：id/计数/耗时/路径；正文、payload、消息流禁止。
3. 失败路径用 `warn`（可恢复/降级）或 `error`（失败），附 `err`。
4. 高频路径（每回合多次）用 `debug`，避免刷屏。
5. 用户操作意图（点击触发）记 `info`，自动流程的内部步骤按需 `debug`。
6. **新增日志流**（新分片前缀）时，必须同步扩 `src/main/log/logger.ts` 的
   `sweepOldShards` 白名单正则 —— 漏改会让该流永不清理且无任何报错。

### 性能遥测节流与开关

- 所有 `perf.*` 只写既有 `main` / `renderer` / `mobile` JSONL，不新增分片；预算、采集下限与长 IPC 覆写集中在 `src/shared/perfBudgets.ts`。
- 耗时使用单调钟 `performance.now()`；O(1) 定长对数直方图按 5 分钟聚合，观测间隔超过 3 个窗口周期即作废，避免休眠样本伪装成长时间超载。
- 每 op 每窗口慢告警至多 5 条，并叠加全局/分级节流；主进程 Event Loop 告警 30s、内存/进程压力 60s、桌面 jank 30s、手机越阈告警 60s。严禁逐 delta、逐事件同步落盘。
- 设 `CS_PERF_LOG=0` 或 `off` 可关闭全部性能探针及写盘，不新增设置页开关。桌面经加载 URL 的 `csPerfLog=off` 传递，手机经公开设置的 `perfLogEnabled` 只读投影传递，主进程日志入口再统一丢弃 `perf.*` 兜底；性能日志仍禁止消息正文、工具入参、payload、事件流、凭据与进程命令行。

## 9. 手机端启动闪退取证（bootTrace）

**问题背景**：手机端 PWA 存在「打开立刻闪退、要点很多次才进来」的问题。
真机日志实测：冷启动连接中约 **12%** 在建连/认证窗口内（<1500ms）被销毁且
**从未完成认证**，而正常连接 connect→auth 仅 p50 61ms。

**为什么不能靠实时上报**：闪退发生在 auth 完成之前，任何 RPC 都来不及发出。

**机制（本地同步面包屑 + 下次启动回传）**：
1. `mobile/index.html` 内联 `boot0` 探针 —— 页面 JS 执行前就记下导航事实
   （`navType` / `activationStart` / sessionStorage 残留 / standalone 模式）。
   **这是唯一能覆盖「死在模块加载前」的窗口**。
2. `mobile/src/log/bootTrace.ts` —— 每次 `mark()` **同步写 localStorage**，
   记录里程碑与 `lastMarkAt`（相对启动的毫秒偏移）。renderer 被强杀时不给
   任何回调机会，只有已落盘的 `lastMarkAt` 才是可信的存活证据。
3. 下次启动读回上一条，交 `@shared/bootTrace` 的 `classifyPrevBoot` 分类
   （判据唯一真源，双端共享，见契约 24）。
4. 判定为真异常时压入待上报缓冲，连接 ready 后经 `device.logs` 回传，
   桌面落成 `main-*.jsonl` 的 `mobile boot verdict`（**warn 级**）。
   去重：**仅在收到 `{ok:true}` 后**才 ack 清除，失败留到下次启动再试。

**分类档位**（五档 + 置信度，宁可标 `unknown` 也不误判）：
`first` / `clean` / `crash` / `crash-suspect` / `reload-crash` / `backgrounded` / `unknown`。

**判据设计要点（改判据前必读，每条都对应一次真机漏报事故）**：
- 主证据是 `lastMarkAt`，**不是 sessionStorage**。Android WebAPK 是单实例
  Activity，Activity 重建时 Chromium 会保留同一 browsing context 的
  sessionStorage —— 用它判「窗口被销毁」会**静默漏报**真闪退。
- **「是否打算连接」必须用 `connect_intent` 里程碑，不能用 `ws_open`**
  （2026-09-28 真机修正）：最常见形态是「页面起来了、准备连、但连接根本没建起来」，
  此时只有 `connect_intent`。用「无 ws_open 即正常」会把这种形态静默吞掉。
- **存活性判据必须里程碑驱动，不能用毫秒阈值**（2026-09-30 真机修正）：
  `lastMarkAt` 从**页面起点**算、含入口 bundle 解析执行（实测「导航→建连」
  2.2–7.5s）。任何「存活 < N ms 才算崩溃」的阈值都会把真闪退判成「活得够长」
  → `unknown` 不报。判据 = **是否停在启动关键路径上**（未到 `ready`）。
- **「曾可用」不等于「正常结束」**（2026-09-30 真机修正）：原判据
  「reachedAuthOk → clean」假设「曾可用 ⇒ 用户自己关的」，但实测存在成串的
  「认证成功后只活 3–6 秒然后无痕消失」（用户视角就是闪退）。区分依据 =
  **是否进过后台**：进过后台（`hiddenAt` 有值）说明用户主动切走后被回收 = 正常；
  从未进后台就无痕消失 = 前台被杀 = 异常。
- **死在页面 JS 之前必须靠导航链发现**（2026-09-30 真机修正）：`index.html`
  内联探针**追加**到导航链 `cs_mobile_navs`（不是覆盖单条）。`startBoot()` 执行时
  若链尾**之前**还有条目，说明那些启动从未跑到本模块（死在 bundle 解析/执行阶段），
  合成崩溃记录上报。单条覆盖式探针会让这类崩溃**零留痕**。
- 未配对（无 `connect_intent`）一律判 `clean`：配对页永远到不了 auth_ok。
- 后台回收（`hiddenAt` 即最后一次写盘）判 `backgrounded` 不报；
  但 `lastMarkAt` **远早于** `hiddenAt` 说明隐藏前就死了，是真闪退。
- **降级链（`slimBootRecord`）不得改变语义**：必须保住 `ended` / `hiddenAt` /
  `connectIntent` 三个判据字段 —— 丢任意一个都会让降级后的记录被误分类。
- **`pushHistory` 必须按 `bootId` 去重**：崩溃后 `CUR_KEY` 仍留着那条未到 ready
  的记录，每次启动都会重新分类它；不去重会把同一次闪退反复入列、反复上报。
- **导航链上限 `NAVS_MAX` 必须双端共享**（`@shared/bootTrace` 导出）：`index.html`
  内联探针按它裁剪、消费端按它判饱和。两处各写各的数字会导致**链一满就静默漏报**
  中间那些「根本没跑到 startBoot」的崩溃 —— 而「打开就闪退」最容易连续触发到饱和。
  消费端必须**逐个取证链内全部非链尾条目**，不能只取一条。
- **降级链的顺序不能反**：`slimBootRecord`（保住判据字段）必须排在「清空 marks」
  **之前**。先清 marks 会让分类判据失效，把真闪退降级成 `clean`。
- **ack 必须校验桌面实际接收**：桌面回包带 `accepted`（实际落盘的 bootId 列表），
  手机端只 ack 交集 —— 只回 `{ok:true}` 会让被丢弃的坏帧/超限条目被误当已送达清除。
- **`activationStart > 0`（bfcache/prerender 恢复）不是一次新启动**：该分支必须
  **排在所有异常判据之前**（恢复记录常带 `reachedAuthOk`，让「曾可用」先跑会误报）。
- **合成记录的输入必须「已被证明没跑到 startBoot」**（2026-10-07 真机事故，本文件
  最贵的一条）：导航链的语义是「**尚未被 startBoot 认领**的导航」，**认领即清空**
  （`writeJson(NAVS_KEY, [])`）。原实现消费后写回「链尾」，而链尾恰是**本次**页面
  （它正在执行 startBoot，必然成功）→ 下次启动把这条成功记录当「死在 JS 前」上报，
  **每次成功导航都产出一条假崩溃**，实测一天 21 条 verdict 里 19 条是幻觉（心跳
  显示页面活了 2 分钟~3.2 小时、且存活期内成功建连过 —— 建连即证明 bundle 跑过）。
- **判据的「自证」能力比灵敏度更重要**：任何「恒真的条件」被当作异常判据，都会
  稳定地造假而不报错。新增观测字段（如心跳 `heartbeatAt`）时应**回头与既有判据
  对账**——本次正是「页面活了 3 小时」与「死在 JS 前」物理不相容才暴露了幻觉。
  凡异常判据，都要能用**独立来源**（连接记录 / 心跳）交叉证伪。

**排查时的分析纪律（踩过的坑）**：用桌面日志推断手机侧行为时，
`gone == null` 的连接**不能当作「存活」** —— 它可能只是缺少 `client gone`
记录（跨天分片 / peerGone 未落盘，实测占 4.3%）。凡「并发存活」类结论，
必须用「伙伴有明确关闭时间且时间区间真重叠」的严格口径复核。
