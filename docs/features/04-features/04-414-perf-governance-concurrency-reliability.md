# 4.414 全链路性能治理与并发可靠性工程（Linux/Windows 双端实证 · 多轮对抗审核收敛）

> 归属：主进程 / 渲染层 / 引擎探针 / 影子 Git / Worktree / 日志与性能监控。代码提交 `30bf601ab`（70 文件，含单测）。纯文档功能归档，不改代码。

## 背景与判据

基于 Linux 9 天日志（2026-12-16 ~ 12-24）与 Windows 1.3.1/1.3.2 分段日志（含 42.2s 主进程冻结现场）联合诊断，定位出双端共性热点：主线程长卡顿、`session:changes-list` 秒级到数十秒延迟、消息快照写放大、Worktree 重复预检、4 并发引擎 CLI 更新雪崩、日志通道名脱敏盲区、启动影子 Git 维护与活跃仓争锁、内置浏览器 512KB 流缓冲 $O(N^2)$ 拷贝。

判据：**功能设计遗漏补齐 + 共性架构能力提取**。按「高内聚低耦合、类型压死错误、能提取公共件则提取」重构为 5 个公共原语 + 1 个纯策略核 + 多处分域内聚收口，历经 DSH / Kimi / Gemini Neon / Codex 多轮跨引擎红队与 4 轮复审收敛至 0 P0/P1。

## 关键落地

### 1. 公共原语与底座
- `src/main/util/concurrency.ts`：`createAsyncSemaphore`（安全 run-with-slot + `AbortSignal` + 幂等释放）、`createKeyedMutex`（FIFO + 空闲即删键 + `isLocked` + `tryRunIfIdle`）、`createLatestWinsGate`（闭包代次闸）。全部闭包隔离，避开 P7 顶层无界缓存门禁。
- `src/main/util/gitPathspec.ts`：`chunkPathspecs`（条数 ∧ 字符双闸 + 单条 4KB 硬拒 + `PathspecTooLongError`）、`parsePorcelainV1Z`（保空白、`R`/`C` 双 NUL `origPath`）。
- `src/main/util/pathIdentity.ts`：`createScopedDirRealpathCache()`（请求作用域祖先目录负缓存，仅 Windows 折叠大小写，保留叶节点 `realpathSync.native`）。
- `src/main/config/engineProbeStore.ts`：16 槽 `(tier, engine)` 无策略存储底座，子集重探绝不写回未请求 `unknown` 占位，代次闸防乱序倒灌；接入 `src/main/ipc/engine.ipc.ts`（10s TTL + `fast`/`full` + `cliUpdateDeps.readCurrent` 单引擎强制现查）与 `src/main/cron/cronRunSupport.ts`。
- `src/main/engine/messageSnapshotPolicy.ts`：标量纯函数快照冷却/截止合并策略，将 `messageStore.ts` 分支从 387 降至 379，`desktopEventProjector.ts` 保持 400/400 零新增分支（`touchActivity` 秒级量化落 `chatStoreHelpers.ts`）。
- `src/main/webbrowser/netBuffer.ts`：`BoundedStreamRing`（O(1) 环形入队/淘汰、延迟物化与延迟脱敏）、`NetLogIndex`（数组+Map 严格同步）、`ByteWatermarkGate`（64KiB 水位门控），100% 兼容既有导出，供后续浏览器抗洪接入。
- `src/renderer/src/hooks/createSharedKeyedQuery.ts` + `useWorktreeMergePrecheck.ts`：`useSyncExternalStore` + `BoundedLruCache(8)` + `requestSeq` 身份校验 + `onEvict` 延后通知，StrictMode 双挂去重、错误保留旧值不死循环；`WorktreeMergeBar` / `WorktreeBranchChip` / `WorktreeMergePanel` 共享单一预检缓存，写后 `invalidate` 防旧态回写。

### 2. 分域收口
- **Git/Changes**：`dirtyFilesFor` 改 `-z --no-renames` + `filterDepLinks` C-escape 解码（修非 ASCII/空格/软链误判）；`gitRead*` 叶子层共享只读信号量(6)，写路径不误包；`sessionGitState` 请求作用域 realpath 缓存与全树回落 fail-closed；`changeTracker.listMerged` 去双跑、`computeDiffScopeFor` 200/16K 双闸；`fsService` 统一 `--no-renames`。
- **Worktree / ShadowGit**：`WorktreeService.repoMutex` 与 `ShadowGit.lockRepo` 委托 `createKeyedMutex`（修 Map 永不删键泄漏）；`shadowGit.refusals` 规范化别名查键（修 Windows 下 `too-large` 2.6 万文件大仓反复重扫）；`runMergePrecheck` 写世代 + `activeWorktreeWriters` 屏障 + 0ms 在途单飞 + 有界漂移重试 + `Promise.all` 并行 entries；`ShadowGitGuard` `startup`-only `skipIfBusy` 两段检查 + `AbortSignal`（显式 `clean`/`gc`/`prune-archived` 绝不跳过，有跳过不推 7 天标记），经 `ChangeTracker.isShadowRepoLocked` → `sessionCoordinatorAssembly` → `SessionManager.shadowMaintenance(mode, opts?)` → `index.ts` 全链接通。
- **CLI 更新**：`globalCliUpdateSemaphore(1) -> withNpmPrefixLock` 固定锁序，`running + aborters` 初始化后获槽，排队取消即时清理、回滚先于释锁；新增独立并发单测。
- **日志与监控**：`logger.ts` 零依赖 `registerSafeLogFieldValues` + `ipcHandle.ts` 启动注入 `Object.values(IPC)`（修 `session:chan********` 盲区）、`sanitizeTrack` 删参考趟、统一 `admit()`、按日合批复用 `writeLine` 签名与失败隔离 ACK；`perfMonitor.noteMainActivity` 零分配有界 stall 归因（仅 `>=500ms` 附带 `activity`），受 `perfLoggingEnabled()` 门控；`memoryPressureRelief` 按既有 `PerfPressure['kind']` 补 `process bloat` 独立分级与冷却，`perfMonitor` 同步按 `processCount` / `processMemoryMb` 触发。
- **长尾**：`sessionGetUserImages` 切异步冷读 + `preStamp`/`postStamp` 3 次有界重试与 `5001` 降级；`usageLedger` 实例级 `bySessionId` 索引；`worktreeIsolateProbe` 复用单次 realpath 缓存；`repairMigratedWorktrees` 包入写世代。

## 验证与待实测

- 4 套串行 `typecheck`（4GB 堆）全部 PASS（0 errors）；定向 vitest 多轮累计 15+ 文件全绿（终轮 4 文件 54/54），**按契约 417 未跑全量**。
- `hooks-guard` / `perf-hygiene-guard` / `check-deps` / `ui-guard` / `arch-budget-guard`（本会话 0 越界）全绿。
- **待用户实测**：含中文/空格软链 Worktree 立即提交为 `noop`、预检报错时合流面板横幅可见且重试钮可点、启动忙仓 `shadow-git` 日志含 `skippedBusyRepos` 且不推 7 天标记、慢 IPC / 卡顿日志 `activity` 可见明文 `ipc:<channel>`。

## 行为口诀

**「并发先抽原语、缓存必带代次与失效边界；Git 路径一律 `-z` 与字符双闸；启动维护只让路不抢锁；日志白名单按字段精确豁免，解压城区先量化再下结论」**。
