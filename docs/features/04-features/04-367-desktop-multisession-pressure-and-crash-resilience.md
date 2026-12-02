# 4.367 桌面端多会话并发压力收口与进程级健壮性（渲染层按会话合批 + 总控台轻量投影 · 侧栏选择器引用缓存 · 主进程流式尾段 O(1) 追加 · OMP 内置 MCP 进程内直调 · 主窗崩溃自愈与外部 SIGTERM 优雅退出）

> 2026-12-02 落地：用户报「Windows 机器上恢复多路 OMP 会话后停在总控台，界面卡死、程序内一整块黑色，随后直接退出」，并附现场进程/线程采样、主进程日志与消息库体量证据；随后在本机（Linux）复现同一形态——渲染进程单核打满 → 整机内存 + Swap 打穿触发 OOM → systemd 连坐 → 黑屏 → 90 秒 `SIGKILL`。同批修完渲染层投影、侧栏选择器、主进程折叠、内置 MCP 传输与主窗生命周期五处。

- **关联文档**：[04-292-main-process-authoritative-messagestore-and-incremental-journal.md](04-292-main-process-authoritative-messagestore-and-incremental-journal.md)（主进程权威消息库与 ops 视图）、[04-01-session-sidebar.md](04-01-session-sidebar.md)（侧栏分组与成员谓词）、[04-207-mission-control-steer-shortcut-and-card-hover-action.md](04-207-mission-control-steer-shortcut-and-card-hover-action.md)（总控台卡片）、[04-12-engine-layer.md](04-12-engine-layer.md)（引擎适配层与 OMP host tools 桥）、[04-285-device-performance-monitor-and-overload-alert.md](04-285-device-performance-monitor-and-overload-alert.md)（高负载观测）、[04-304-perf-diagnostics-scan-skill.md](04-304-perf-diagnostics-scan-skill.md)（现场取证 skill）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目 · **契约 757 / 758**（新增）。
- **涉及核心文件**：`src/renderer/src/store/desktopEventProjector.ts`、`src/renderer/src/store/sessionCardSummary.ts`（新）、`src/renderer/src/store/chatStore{Types,Helpers,Runtime,SessionActions}.ts`、`src/renderer/src/components/mission/{MissionControl,SessionCard}.tsx`、`src/renderer/src/components/sidebar/{sidebarModel,SidebarGroups}.tsx`、`src/renderer/src/hooks/useBackgroundRunningIds.ts`、`src/shared/messageFold.ts`、`src/shared/messageOps.ts`、`src/main/engine/messageStore.ts`、`src/main/engine/subagentStream.ts`、`src/main/engine/omp/{ompSubagentBatch,hostToolsBridge}.ts`、`src/main/engine/plugins/omp.plugin.ts`、`src/main/engine/{builtinMcp,toolProviders}.ts`、`src/main/infra/mcpLoopback.ts`、`src/main/{browser/BrowserService,computer/ComputerService,xagent/agentsMcpProvider}.ts`、`src/main/index.ts`、`src/main/engine/dsh/DshServerHost.ts`。

---

## 一、判据：四条功能设计遗漏 + 三条纯代码 bug

现场证据先排除了「机器不行 / 杀软主因」：卡死时段整机 CPU 仅 41%，GPU 进程 0%，CPU 全在 CyberSlots 自己的两个主线程里（渲染进程主线程持续约 95–101% 单核、主进程主线程 52–62% 单核），而渲染进程**不做磁盘 I/O**（落盘都在主进程）——杀软能拉长写盘等待，造不出「纯内存 JS 线程空烧 70 分钟」。

- **① 功能设计遗漏：跨会话事件投影只按「单会话实时」规划，未规划多会话并发下的合批与卡片轻量投影。** 16 路流式事件在 16ms 窗口内高度交错，`coalesceEngineEventEnvelopes` 只合并**紧邻同会话同类型** delta，实际几乎不合批；于是每个信封各触发一次完整 Zustand `set()` 广播（`useSyncExternalStore` 下**每次 `set()` 都会同步跑遍全应用已挂载的 selector**）。同时总控台 `running` / `interrupted` / 前 12 张 `done` 卡全部 `hydrate` + 挂载即 `pinHistory()`，绕过渲染层 8 份 / 24MiB 的 LRU，把 57 MiB+ 历史死钉在渲染进程里；`SessionCard` 又订阅整份 `ui[id].messages` 且无 `memo`，每条 delta 都重渲染并全表倒扫。
- **② 功能设计遗漏：侧栏分组选择器只按「小数据量」规划，未规划高频 `set()` 下的缓存口径。** 每个 `WorkspaceGroup` / `ProjectGroup` 在 selector 里对**全量会话**做 `some()` + `pathKey()` 路径正则归一化（用户现场 489 个会话、本机复现 996 个），`useBackgroundRunningIds` 也无缓存地被 30+ 个调用点重复全表扫描——单次 `set()` 就是数万次迭代，光这一条就足以把单核跑穿。
- **③ 功能设计遗漏：内置 MCP 只规划了「外部引擎形态」（stdio 子进程 + loopback HTTP），未规划宿主引擎的进程内形态。** OMP 的 host tools 由宿主自己执行，却仍按外部引擎的接法为**每个会话 × 每个启用的内置 MCP** 各派生一个 `CyberSlots.exe`（`ELECTRON_RUN_AS_NODE=1` 跑 `server.mjs`）走 stdio，再由该子进程发 `127.0.0.1` HTTP 回到**同一个主进程**——20 个 `omp.exe` 会话叠加 Electron 自身进程后，现场出现 93 个 `CyberSlots.exe`、25.3 GiB 工作集，把 32 GiB 机器推入页面文件（主进程 `heapUsedMb` 甚至大于 `rssMb`，说明 V8 堆已被换出）。
- **④ 功能设计遗漏：主窗生命周期只规划了「正常创建 / 隐藏 / 退出」，未规划渲染进程崩溃后的观测与恢复，退出流程也只规划了「用户主动发起」。** 渲染进程被信号或 OOM 杀掉后，主进程既不记日志也不重载，窗口只剩 `backgroundColor: chrome.bg` 的深色空壳（用户看到的就是「整块黑」）；`before-quit` 只认用户点击与确认框，外部 POSIX `SIGTERM`（systemd scope stop / 注销）落进交互式确认框等人点，90 秒后被 systemd 整组 `SIGKILL`。
- **⑤ 纯代码 bug（不入功能列表，见 BP-ENG-036）：主进程流式折叠对累计全文做前缀比对。** `pureTextAppend` 每条 delta 都 `next.text.startsWith(old.text)`，强制 V8 把 `ConsString` 平坦化并逐字节比对整段历史；单段 64 KB 正文的 4000 条 delta 实测吃掉约 620 ms 纯 CPU，长正文退化为 O(L²)。
- **⑥ 纯代码 bug（见 BP-ENG-037）：OMP 子代理转录随会话收口不释放。** `OmpSubagentBatch.onSessionSettled()` 只清索引，不清 `subagents` 里已终态视图的转录（2000 条不截断正文）、`taskPrompt` 与 `resultText`，整条 adapter 生命周期常驻。
- **⑦ 纯代码 bug（见 BP-ENG-038）：DSH 复用连接在 `CONNECTING` 阶段被关闭抛未捕获异常。** `DshServerHost.closeWs()` 直接 `ws.close()`，WebSocket 尚未建连时会异步抛 `WebSocket was closed before the connection was established`，落成主进程 `uncaughtException`。

## 二、渲染层：按会话合批 + 总控台轻量投影 + 侧栏选择器缓存（契约 757）

- **单次 `set()` 的批量归约（`desktopEventProjector.ts` / `chatStoreHelpers.ts`）** —— 新增 `BATCHABLE_UI_EVENTS`（`text.delta` / `thinking.delta` / `tool.upsert` / `plan.update` / `usage.update` / `system.notice` / `session.shadowRefusal` / `background.*` / `subagents.*` / `thinking.update` / `commands.update` / `swarm.update` / `tower.*` 与主进程自持排队事件）与 `isBatchableUiEnvelope()`；`flushReadyItems()` 把**连续可合批**的信封段交给 `processBatchableEnvelopes()`：先按 `sessionId` 归并成「每会话一份 plan」（ops 按到达序拼接、runtime 步骤按序保留、只记最后一条 `plan.update` 条目 / 最后一条 `text.delta` 回合号 / 最后一条 `usage` / 最后一条活动事件），再经新原语 `mutateUiBatch()` **一次性广播单次 Zustand `set()`**（每会话只做一次 `applyOpsTolerant`）。副作用仍在 `set()` 之后按会话补跑（missing-anchor 补水合、`touchHistory`、plan 预览推进、溢出提示收敛、`noteActivity`）。不可合批事件与单信封路径原样走 `processDesktopEnvelope`，**每会话事件与 ops 顺序严格不变**。
- **轻量卡片投影（新增叶子 `sessionCardSummary.ts` + `SessionUiState` 三字段）** —— 卡片所需纯函数（`findPendingRequest` / `summarizePlanEntries` / `planProgress` / `finalReply` / `lastStep` / `lastError` / `hasUnansweredUserTurn` / `fileStats` / `extractSessionCardSummary`）下沉为叶子模块，`SessionUiState` 增 `planProgress` / `pendingRequest` / `cardSummary`（约 200B）。水合落位时（`chatStoreSessionActions.hydrateSession`）同步写好三字段；流式期由 `applyLightweightProjections()` 增量维护 `plan.update` 与审批事件；`turn.ended` 收口时重算 `pendingRequest` 并在已水合时重取 `cardSummary`。LRU 淘汰仍清 `messages` + `hydrated`，但**保留 `cardSummary`**，卡片因此不再需要 `pinHistory()` 也不会 hydrate→evict→hydrate 抖动。
- **卡片订阅面收窄（`SessionCard.tsx` / `MissionControl.tsx`）** —— `running` 卡 `hydrate={false}`、**不订阅 `ui[id].messages`**、不 pin、不拉磁盘历史，全部数据来自 `lastActivity` / `usage` / `planProgress` / `bgPending` / `goal` 等轻量投影；`done` / `interrupted` 卡按 `(id, updatedAt)` **每代最多水合一次**（`hydratedForRef` 阻断抖动），历史被淘汰后改用 `cardSummary` 展示成果摘要 / 文件统计 / 进度 / 进行到哪一步；只有 `inbox` 卡保留 pin（卡面要实时直批与错误重试）。`interrupted` 列新增 `INTERRUPTED_HYDRATE_CAP = 8` 冷启帽；总控台键盘流 `a` 键优先读 `pendingRequest`，缺省才回扫消息。组件外层包 `React.memo`，`hasUnansweredUserTurn` 只在 `meta.status === 'error'` 时计算。
- **侧栏选择器引用缓存（`sidebarModel.ts` / `SidebarGroups.tsx` / `useBackgroundRunningIds.ts`）** —— 新增 `liveWorkspaceIdSet(sessions)` 与 `liveProjectKeySet(sessions, workspaces)`：按**引用**缓存「存在未归档侧栏成员的 workspaceId 集 / projectKey 集」，与 `isLiveWorkspaceMember` / `isLiveProjectMember` 严格同源（契约 134），把 25+ 分组每次流式 `set()` 的 `O(groups × sessions × pathKey)` 降为 O(1) 指针命中 + 哈希查询。`useBackgroundRunningIds` 新增 `selectBackgroundRunningChatSignature(sessions, ui)`（按 `(sessions, ui)` 引用缓存，只扫 `Object.keys(ui)` 活跃集，且用会话 id 集过滤孤儿）与 `selectXAgentActiveSignature(parentSignals)`，30+ 个 `useSessionActivityMap()` 调用点共享同一份计算。
- **活动行惰性取值（`chatStoreRuntime.ts`）** —— `noteActivity` 对 `text.delta` 只记「待定文本」标记，**在 200ms 节流回调触发时**才倒扫取「最近一条非空正文」并用 `firstLinePreview()` 先切 400 字符再 `trimStart`；不再对每条 delta 倒扫消息数组、也不再对 100KB+ `ConsString` 做整串 `.trim()` 平坦化。工具标题 / 思考中 / 错误首行仍即时覆盖，节流窗口内后到值仍覆盖先到值。

## 三、主进程：流式尾段 O(1) 追加（纯代码 bug 修复，契约无新增）

- **`tryFoldTailAppend()`（`src/shared/messageFold.ts`）** —— 当事件是 `text.delta` / `thinking.delta`、目标恰为**尾段**同 `turnId` 的流式文本、`messageId` 未变化（或未携带）、`thinking` 的 `durationMs` 未变化时，直接返回 `{ next, ops: [{ op: 'appendText', id, text }] }`；任一前提不满足一律回落通用 `foldMessages + diffMessages`，语义逐字段等价（单测锚点 `src/shared/messageOps.test.ts`）。
- **`MessageStore.fold()` 接快路径（`src/main/engine/messageStore.ts`）** —— 命中快路径时跳过 `diffMessages` 的全数组扫描，直接推进 rev / journal；`pureTextAppend()` 同批改为**先比廉价标量键、最后才 `startsWith`**，未命中时不再白扁平化 `ConsString`（`rmSync` 未用导入为既有告警，按改动边界未动）。

## 四、OMP 内置 MCP 进程内直调（契约 758）

- **进程内规格（`src/main/infra/mcpLoopback.ts`）** —— 新增 `InProcessMcpServerSpec` 与 `McpLoopback.inProcessHostServer(sessionId)`：直接读 manifest、直接 `onCall`，**不派生 `CyberSlots.exe` 子进程、不起 loopback HTTP 回环**；仍完整保留 `callId`、`onDeliverySettled(true/false)` 与 `AbortSignal` 语义（中止时回调 `false` 并回收底层 promise，绝不产生 `unhandledRejection`）。
- **桥接层（`src/main/engine/omp/hostToolsBridge.ts`）** —— `HostMcpServerSpec` 增 `'in-process'` 变体，新增 `McpInProcessClient`（`listTools` / `callTool` / `close` 与 stdio/HTTP 客户端同形，取消信号前置判 `aborted`），`OmpHostToolsBridge.connect()` 按变体分派；单个 server 失败仍只记账不阻断其余 server。
- **投影链（`builtinMcp.ts` / `toolProviders.ts` / `omp.plugin.ts`）** —— `BuiltinMcpProvider` 增可选 `ompHostMcpServers(sessionId)`；`collectBuiltinMcp()` 产出 `ompHostMcpServers`（provider 未提供时回落其 `acpMcpServers` 的 stdio 投影，保持第三方 provider 兼容）；`projectOmpHostMcpServers()` 接受混合规格并分别投影；`OMP_PLUGIN.createAdapter` 改传 `builtinMcp.ompHostMcpServers`。`BrowserService` / `ComputerService` / `AgentsMcpProvider` 各暴露 5 行 `ompHostMcpServers()` 返回 `[this.mcp.inProcessHostServer(sessionId)]`。
- **边界** —— 只对**内置** browser / computer / agents 生效；扩展注册表里的用户 stdio / http / sse 条目仍按原 transport 投影（SSE 仍显式记账跳过），行为零变化。

## 五、进程级健壮性：主窗崩溃自愈 + 外部 SIGTERM 优雅退出 + DSH 连接关闭竞态

- **主窗渲染进程观测与有界自愈（`src/main/index.ts`）** —— 主窗挂 `render-process-gone`：记 `error` 级日志（`reason` / `exitCode` / 是否正在退出或系统注销）；非退出态、非 `clean-exit` 且窗口未毁时，**60 秒窗口内最多 3 次**在 500ms 后 `reload()` 自愈（超出上限只记日志，不无限重载）。同时补 `unresponsive` / `responsive` 观测日志——黑屏不再是无记录的静默态。
- **外部 POSIX `SIGTERM` 跳过交互确认（`src/main/index.ts`）** —— `process.once('SIGTERM')` 置 `osSessionEnding = true` 并 `app.quit()`，直接走既有 `QuitFlow` 的「中断标记 → 服务清理 → 最终退出」链路，不再被「有活跃任务」确认框钉住直到 systemd 90s `SIGKILL`。Windows 分支不变（`session-end` / `query-session-end` 语义独立）。
- **DSH 复用连接关闭竞态（`src/main/engine/dsh/DshServerHost.ts`，纯代码 bug）** —— `closeWs()` 先挂空 `error` 监听吞掉关闭期预期错误，再按 `readyState`：`CONNECTING` 走 `terminate()`，其余走 `close()`；`WebSocket was closed before the connection was established` 不再落成主进程 `uncaughtException`。

## 六、验证与待实测

- **定向单测**：28 个文件 / 343 例全绿（含本批新增：`desktopEventProjector.test.ts`「5 条交错多会话信封只触发 1 次 `set()`，且 `planProgress` 正确」、`useBackgroundRunningIds.test.ts`「选择器按 `(sessions, ui)` 引用缓存 + 只扫活跃键 + 侧栏两套集合与成员谓词同源」、`MissionControl.layout.test.tsx`「运行卡零 `sessionMessagesGet` 且进度来自 `planProgress`」「完成卡历史淘汰后仍显示摘要且只水合 1 次」、`messageOps.test.ts`「`tryFoldTailAppend` 与通用路径逐字段等价 + 边界回落」、`ompSubagentBatch.test.ts`「`onSessionSettled` 释放终态转录但保留在跑视图」、`hostToolsBridge.test.ts` / `builtinMcp.test.ts` / `mcpLoopback.test.ts`「in-process 规格零子进程、listTools/callTool/close/取消与投递结算语义」、`DshServerHost.error.test.ts`「关闭期错误不外溢」）。按契约 417 **未跑全量**。
- **`npm run typecheck:web`（tsc + 全链静态守卫）/ `typecheck:tests`**：**exit 0**。`typecheck:node` 对本批改动文件 0 报错（工作区另有 3 个并发会话在途测试文件的既有 TS 错，未触碰）。涉改 27 个代码/测试文件 `oxlint` **0 error**（1 条既有无关 warning）。
- **待用户实测（Windows 多路并发）**：启动打包版 → 总控台批量恢复 10–16 路 OMP → 停留 1–2 分钟：界面可点击可滚动、不白屏不卡死；任务管理器中 `CyberSlots.exe` 数量不再随 OMP 会话数线性增长（不再每会话 × 每内置 MCP 派生一个）；运行卡活动行、TODO 进度条与完成卡成果摘要仍正常刷新，点击进入会话能完整拉回历史；单个 OMP 会话调用内置浏览器 / 电脑 / xagent 工具可正常返回。
- **待用户实测（Linux 生命周期）**：外部 `SIGTERM`（如 `systemctl --user stop`）关闭程序 → 不弹退出确认、落盘中断标记后优雅退出，不再 90 秒后被整组 `SIGKILL`；若渲染进程被杀，主窗在 3 次以内自动重载恢复且日志留下 `main renderer process gone` / `reloading main window after renderer crash`。

## 七、行为口诀

**「多路流不是多份 UI —— 一批事件只许喊一次 `set()`；卡片要的是摘要不是历史，运行卡更不许为看进度去拉整份消息；选择器必须按引用缓存，别让每次推送都全表点一遍名；内置 MCP 就在本进程里，别为每个会话再造一个自己；窗口崩了要留痕也要能自己回来，外部叫停就别再等人点确认。」**
