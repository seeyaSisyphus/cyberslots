# 4.422 卡顿根因治理：全引擎内置 MCP 网关直连、流式存储/冷读底座与双端防风暴收口

> 归属：主进程 MCP 传输 / MessageStore 与远程冷读 / Git & ShadowGit 与斜杠扫描 / 内存与进程泄压 / 桌面事件投影与渐进挂载 / 移动端缓存与重连防风暴。判据：**高并发重载与重连场景下的性能与生命周期功能设计遗漏补齐 + 公共底座提取**。纯文档功能归档。

## 背景与目标

2026-12-26 现场诊断：16 GB 物理内存被正式版进程树（10.76 GB，含 33 个 `ELECTRON_RUN_AS_NODE` stdio MCP 子进程约 2.4 GB）与并行 dev 实例（约 7.1 GB）及外部进程压爆，Swap 吃掉 7.4 GB（89.7%），PSI `io full avg60=16.5%`，出现主进程 23.6s 假死、渲染层 5.7s / 13.7s 冻屏、`slash:list` 18.4s、`changes-list` 34.4s、主进程 `largeObjectMb` 飙至 184~293 MiB（`heapUsed` 单次 1 分钟暴涨 +205~463 MiB）。

落地前已完成 6 项真实 CLI 探针（`agy 1.6.4` / `pi 1.11.0` / `claude 2.1.357` / `codex 0.180.0`），确认全部支持无状态 Streamable HTTP 网关直连，同时实测抓出 4 个必须代码显式兜底的坑：
1. **本地代理劫持回环**：不设 `NO_PROXY` 时 4 引擎全部无法连上回环网关；补齐 `NO_PROXY=127.0.0.1,localhost` 后全部直连。
2. **Claude 默认 60s 超时早断 TCP**：`claude` HTTP MCP 不设 `MCP_TOOL_TIMEOUT` 时 60,003ms 直接断 TCP 且不发 `notifications/cancelled`。
3. **`server/discover` 新协议探测**：`agy` / `claude` 会先发送 `server/discover`，需网关单点返回 `-32601` 且不刷告警，客户端自动回退 `initialize`。
4. **取消线协议差异**：`pi` / `claude` 发 `notifications/cancelled`；`codex` 早断 TCP 并发 `notifications/cancelled` 双发，要求投递结算闩锁（`DeliveryLatch`）幂等且撤单追踪保留至真实结算。

本对话代码已随 11 笔功能提交与两次合并落入主干（`010a259a1`、`ba8eb6ea3`、`8fb314dc3`、`e5cad563d`、`adb1c7fc3`、`604d13c92`、`6db9fefe9`、`58827ff5f`、`43bbc15a6`、`33d41ad33`、`d28d98a8e` 及合并提交 `367167fe8`，扩展自定义 ACP 内置 MCP 声明补齐 `builtinMcpTransport: 'none'`）。架构设计稿经 7 轮三路对抗式审校收敛至 `0B/0H/0M`，实施代码经 6 轮三路独立代码审校 + 接缝包回归后 `0B/0H/0M` 签收。

---

## 一、分层依赖门禁与全引擎内置 MCP 网关直连（零子进程）

### 1.1 分层 DIP 与门禁 D16 / D17
- `scripts/check-deps.mjs` 新增 **D16**（`src/main/util/` 叶子层禁止反向依赖 `engine` / `remote` / `browser` 等领域目录）与 **D17**（`src/main/infra/` 协议传输叶子层禁止反向依赖领域目录及 `electron`），配 `--selftest` 正反例，并在 `scripts/deps-baseline.json` 登记既有历史边（`builtinMcpHttpGateway.ts` 对 `SessionMcpRouter` 的反向依赖已通过 DIP 清除）。

### 1.2 网关依赖倒置与双路由统一内核
- `src/main/infra/builtinMcpHttpGateway.ts` 引入 `McpGatewayAuthorizer` 授权端口，仅保留共享宿主路由 `/mcp/<engine>/<serverName>` 与新增直连路由 `/mcp/session/:serverName`，两者共用：
  - `server.requestTimeout = 0` 与 `keepAliveTimeout = 65_000`；
  - `GET/DELETE` 先鉴权后返回 `405`（无 `Mcp-Session-Id` 共享内存状态）；
  - `server/discover` 返回 HTTP 200 + JSON-RPC `-32601` 且不打告警日志；
  - `tools/call` 策略拒绝（`policyDisabled`）返回 HTTP 200 + `result.isError: true`；
  - `notifications/cancelled` 先锁 `DeliveryLatch(false)` 再 abort：直连模式以不透明 `direct:<tokenId>` 为 `authScopeKey`（日志/追踪键绝不出现明文凭据），忽略请求体 `_meta` 自报的 `claimedSid`，严格按 `serverName + === jsonRpcId` 1:1 撤单；在途与撤单追踪保留至 HTTP 响应真实写完结算。

### 1.3 `SessionMcpRouter` 独占租约与代次水位
- `SessionMcpRouter`（`src/main/engine/mcp/SessionMcpRouter.ts`）实现 `McpGatewayAuthorizer`，按 `(cyberslotsSessionId, adapterEpoch, serverName)` 为每路允许的内置 MCP 签发独立高熵随机凭据，四维绑定（`token → { cyberslotsSessionId, adapterEpoch, serverName, role }`）：
  - **不采信引擎自报会话 ID**：服务端只从凭据表反查 `cyberslotsSessionId` 传给 `server.execute`，并强校验 `entry.serverName === route.serverName`（跨 server 或跨端点重放一律拒绝）。
  - **fail-closed 角色与只读隔离**：`readOnly`（Sidechat）与 `derivedKind: 'xagent'`（`agents`/`terminal` 排除）按 `sessionMcpAccess` 策略门控，未签发即无凭据，网关对未知/失效凭据恒 401/403。
  - **代次水位线（`directEpochFloor`）**：`retireDirectSession` 将水位推进到 `maxAdapterEpochExclusive` 并吊销 `< nextFloor` 的全部在途租约；`forgetDirectSession` 吊销活跃租约但保留有界 LRU（上限 4096）水位，防并发删除窗口旧代构建恢复后重签旧代凭据。
  - **全路径兜底吊销接线**：`RuntimeLifecycleHost` 必选回调 `onAdapterEpochBumped` 在 `sessionRuntimeLifecycle.bumpAdapterEpoch` 与 `disposeAll` 统一触发 `retireDirectSession`；`SessionManager.disposeAll` 调 `retireAllDirectSessions`，`onSessionDeletedState` 调 `forgetDirectSession`；`closeSession` 使用 `claudeMcpConfigFilePattern(sessionId)`（正则转义 + 严格边界，匹配历史名、`.e<epoch>-<leaseSeq>` 与 `.e<epoch>-stdio-<seq>`，防止 `s1` 误删 `s10`）异步清理私有配置目录。

### 1.4 生命周期租约 `DirectMcpSessionLease` 与 RAII 封装
- `src/main/engine/mcp/directMcpLease.ts`：
  - 超时唯一真源：`clientTimeoutMs = gatewayServer.callTimeoutMs + 15_000`（`browser/computer` 285s、`agents` 3675s、`sessions/terminal` 75s，守契约 750）。
  - `isRevoked()` 同时读取本地吊销标志与 `router.isDirectLeaseActive`（有内置端点时外部 `retireDirectSession` 也会令其立即为 `true`）。
  - **空内置 vs 只读的区分**：非只读会话 `allowedBuiltinServers.size === 0` 时返回保留 `externalEntries` 且 `revoked: false` 的租约（用户外部 MCP 不丢）；`readOnly` / `staleEpoch` / `forbidden_role` / `fallbackToStdio` 才返回 `revoked: true` 的空租约。
  - 仅在网关缺失或 `gateway.ensure()` 失败时回退 `fallbackToStdio`（`staleEpoch` 绝不回退 stdio 规避安全拦截），回退记 `compatAudit`。

### 1.5 四引擎纯函数投影器与凭据零泄露（`builtinMcpProjection.ts`）
- 所有投影器前置调用 `filterReservedExternalEntries()`，剔除与 `BUILTIN_MCP_SERVER_NAMES` 撞名的外部伪装条目，保留用户外部条目的 `url`/`headers`/`env`，并复用签发租约时的 `access.externalEntries` 快照（消除 TOCTOU 二次求值不一致）。
- `projectDirectAcpHttpServers`：`{ type: 'http', name, url, headers: [{ name: 'Authorization', value: 'Bearer ...' }] }`。
- `projectDirectPiServers`：`{ url, headers: { Authorization: ... }, exposure: 'direct', timeout: Math.ceil(clientTimeoutMs / 1000) }`（仅内置带 timeout 秒数）。
- `projectDirectClaudeConfig`：源序 `builtin → user(legacyPath) → ext`，写入 `userData/claude-mcp/claude-mcp-<sid>.e<epoch>-<leaseSeq>.json`（权限 `0o600`，非 Windows 在 rename 前 `chmod` 防 umask 放宽），返回 `ownedMcpConfigPath` 与 `mcpToolTimeoutMs`（取各端点 `clientTimeoutMs` 最大值）。`await mkdir` 后与 `await writeJsonAtomic` 后**双重检查 `haveBuiltin && input.lease.isRevoked()`**，写后发现已撤销立即 `rm` 清理落盘文件。
- `projectDirectCodexArgs`：使用 Codex 原生 `bearer_token_env_var`（环境变量名 `CYBERSLOTS_MCP_TOKEN_<SANITIZED_ID>`，校验非空且清洗后互不重复）与 `tool_timeout_sec = Math.ceil(clientTimeoutMs / 1000)`，**命令行 `argv` 零明文凭据**，彻底淘汰 `codex-manifest-*.json` 与 Windows 32KB argv 风险；`CodexAdapter` 与 `codexSpawnError.ts` 在 `codexSpawnEnv`（含 Harness `/_TOKEN$/i` 环境清洗）**之后**合并 `extraEnv` 注入凭据环境变量。
- 客户端超时补强：
  - `resolveClaude.ts` 的 `applyClaudeMcpToolTimeout` 仅接受正安全整数（`number` 或 `/^\d+$/`），在目标值更大时覆写进程 `MCP_TOOL_TIMEOUT`（先 `deleteEnvKey` 清大小写变体），并对 `~/.claude/settings.json` 中更小 `MCP_TOOL_TIMEOUT`（会被 CLI 后读覆盖进程 env）打 `log.warn`。
  - `src/main/util/loopbackProxyEnv.ts` 的 `withLoopbackNoProxy` 大小写不敏感合并去重追加 `127.0.0.1,localhost,::1`（Windows 单写 `NO_PROXY`，POSIX 双写 `NO_PROXY` 与 `no_proxy`），统一接入 `claude` / `codex` / `pi` / `antigravity` / `opencode` / `dsh` 6 引擎 spawn env 出口。

### 1.6 引擎插件与适配器接入矩阵（`EngineDescriptor.builtinMcpTransport`）
| 声明值 | 引擎 | 落地要点 |
| --- | --- | --- |
| `'in-process'` | `omp` | 保持进程内 `inProcessHostServer()`（契约 758） |
| `'gateway-shared'` | `opencode`、`dsh` | 复用 `/mcp/<engine>/<serverName>` 共享宿主路由 |
| `'gateway-direct'` | `pi`、`claude`、`codex`、`antigravity` | 走 `acquireDirectMcpLease` + `DirectMcpSessionLease`；`antigravity` 额外消费 `initialize` 的 `capabilities.mcpHttp` 能力门控（`AntigravityMcpSession` 管理 `prepare` 双检、重签、`revoke` vs `dispose`、`revokeIfProcessExited`），旧版 `agy`（无 `mcpHttp`）自动回退 stdio |
| `'none'` | `kimi` 与自定义 `acp`（`acp.plugin.ts`） | 降级/不注入（`CustomAcpAdapter` 固定 `mcpServers: []`） |

- 4 个直连插件均将 `acquireDirectMcpLease` 之后的投影与 `new *Adapter` 放在**同一个 `try/catch`** 中，任何异常统一 `mcpLease?.revoke()`（Claude 同时清理私有配置文件）；`builtinMcp.prewarm('gateway')` 仅在 `endpoints.length > 0 && !isRevoked()` 时调用。
- Claude `legacyPath` 所有权保护：`mergeClaudeMcpConfigs` 显式返回 `ownedPath`（透传用户 `legacyPath` 时为 `undefined`），stdio 回退也使用带代次的唯一文件名 `.e<epoch>-stdio-<seq>`，杜绝退出清理误删用户配置文件或旧代 `rm` 竞态误删新代配置。
- 适配器生命周期对齐：4 个直连适配器在 `cancel()` 任何 `await` RPC 之前与看门狗开火时同步调用 `mcpLease.abortInFlight()`（中止在途孤儿调用但保留租约给下一回合），正常 `turn.ended` 不调用；`EngineAdapter` 新增 `McpAccessSyncable` 与 `StandbyPoolDetachable` 能力面（守契约 486，不污染主 `EngineAdapter` 核心签名）。
- `BuiltinMcpProvider.prewarm(mode: 'gateway' | 'stdio' | 'in-process')` 拆分业务元数据预热与 `McpLoopback.ensure()`，`CollectedBuiltinMcp` 改记忆化惰性 getter，`index.ts` 的 `browser.warmEndpoint()` 加模式门控，消除白开 5 个闲置 loopback HTTP 端口。

---

## 二、流式存储、journal 状态机、伴生索引与远程冷读底座

### 2.1 V8 大对象线（`128 KiB`）与流式原子写
- `src/main/engine/messageStoreRecovery.ts`：`STREAMING_CHUNK_BYTES = 32 * 1024`（32 KiB，即便 UTF-16 双字节也仅 64 KiB，低于 V8 指针压缩 `kMaxRegularHeapObjectSize = 128 KiB`，分配在 New Space 由 Minor GC 回收），流式冷读阈值由 10 MiB 下调至 2 MiB；`scanSnapshotFacts` / `scanJournalFacts` 的跨块重叠带使用 `(carry + chunkText).slice(-32)` 防短 chunk 丢字节。
- `src/main/util/atomicFile.ts`：新增 `writeJsonArrayAtomic(file, items, { prefix, suffix, fsync })`，预分配单个 256 KiB 外部 Buffer 槽，逐条 `JSON.stringify` 后立即编码刷槽并释放 JS 字符串（支持 `{ version, removed: [...] }` 自描述包装），循环处理短写，异常时安全 `close()` 并删除唯一 `.tmp-<pid>-<seq>` 文件。`writeFileAtomic` / `writeJsonAtomic` 支持 `AtomicWriteOptions.mode`（非 Windows `fsp.chmod` 强设权限）。
- `.undo-bak.json` 治理：
  - `sessionLifecycleOpsCoordinator.undoToMessage` 改为异步 `writeJsonArrayAtomic` 流式原子写，**只备份被截断尾段 `messages.slice(idx)`** 并附自描述头 `{ version: 1, sessionId, undoneAt, cutIndex, cutMessageId, anchorBeforeId, removed: [...] }`（不再同步 `JSON.stringify` 整份历史或永久双份存盘）。
  - 数据目录迁移 `dataDir.ts` 与 `pathRebase.ts` 跳过 `.undo-bak.json`（避免把对象包装误当消息数组 `rebaseMessages`）。
  - 启动期低优先级 `sweepStaleUndoBackups`（`messageJournalBuffer.ts`，在 `SessionManager` 启动链调用）异步删除对应会话已不存在的孤儿备份及 mtime 超 7 天的备份。

### 2.2 journal 合并、`journalResetPending` 状态机与 `evictGen` 防丢数据
- 外拆叶子模块（消除 `messageStore.ts` 超 400 分支棘轮，守高内聚低耦合）：
  - `messageJournalBuffer.ts`：250ms 攒批窗内连续同 `id` 未封口 `appendText` 合并（净减 `journalOps`/`journalBytes` 计数并同步更新 `st.bytes`）；`canEvictCleanly`（要求 `!st.dirty && !st.snapInFlight && !st.journalFlushInFlight && st.activeWrites === 0`）与 `shouldArmJournalFlushTimer`（`journalResetPending === true` 时**无条件返回 `false`**，不在退避或 `resetJournal` 在途期间挂 250ms `flushTimer` 打断退避）；`executeJournalFlushTask` 在串行链内弹出 `st.pendingOps` 保 FIFO，`resetJournal` 失败保持 `pendingOps` 不动并走指数退避，`append` 失败将封口批次回插队首；`backfillMetaIndexIfClean` 严格核验 `reconciledClean` 与 `jrnStamp` 后回填伴生索引。
  - `messageMetaIndex.ts`（`MessageMetaIndexStore`）：落盘伴生索引（含 `diskFullStamp`、`messageCount`、`hasPlan`/`lastPlanSummary`、`lastValidContextUsed` 与 5 态纯消息 `tailActivities`），为 `session.digests` 提供 O(1) 零盘读候选。异步 `preload()` 期间维护 `writtenBeforeLoad` 与 `deletedBeforeLoad`（`invalidate()` 捕获 `entries.delete(sessionId)` 返回值防止 `.then() → .finally()` 微任务窗口漏标 `dirty`），`flushNow()`/`dispose()` 等待 `preload` 落盘，带 `disposed` 守卫禁止退出后再挂定时器。
  - `messageUnsettledIndex.ts`：增量维护未结算卡 ID 集（排除已打标 `content.bgFallbackSettled` 的工具卡，包含未答 `permission`/`ask_user`），`canSuspendAdapterCore` 优先走 `unsettledIdsOfIfResident` O(1) 判定。
  - `messageStoreStats.ts`、`sessionSearchIndex.ts`：外拆常驻字节/统计与搜索索引逻辑。
- `messageStore.ts` 状态机关键不变式：
  - **快照与 journal 水位**：写快照落盘后立即推进 `lastSnapshotRev` 与 `replaceAllRev <= lastSnapshotRev` 判定（`buildLoadedState` 对 `replayedJournal || reconciled` 的 `lastSnapshotRev` 与 `replaceAllRev` 统一用 `-1` 哨兵避免假阳性）；`resetJournal` 前进入 `journalResetPending = true` 并阻断向未清旧 journal 追加新 ops（Phase 1 `flushJournalNow` 与 `appendPendingInline` 同受门控），成功后立即冲刷积压 `pendingOps`；重试定时器具备入口/回调双 `states.get(id) === st` 归属守卫与 6 次上限，`armResetJournalRetryTimer` 入口主动清除残留 `flushTimer`。
  - **单飞合流与退出**：`flushJournalNow` 以 `journalFlushInFlight` / `flushRequestedWhileInFlight` 在途单飞合流（成功才单次跟进，失败交指数退避），`flushAll()` 按捕获 `st.rev` 循环排空至静止点后抛真实首错（保留 `!shuttingDown` 仅门控定时器/自动快照）。
  - **单调 `evictGen` 防并发清空**：`evictWithOutcome` 每次移入 `pendingEvict` 时递增 `st.evictGen` 并把代号传给 `finalizeEvict`；若期间会话被 `state()`/`append` 复活并再次触发 `evict`（`myEvictGen !== st.evictGen`），旧 `finalizeEvict` 只返回 `'revived'`/`'failed'`，**绝不摘除新 `evict` 的 `pendingEvict`、不覆写 `states`、不清空 `st.messages`/`pendingOps`**，彻底封死 `evict #1 → revive+write → evict #2` 把磁盘 `.json` 写成 `[]` 并误删 journal 的数据丢失链。
  - `delete()` 对 `states` 与 `pendingEvict` 同步清理状态与全部定时器并在各自 `await chain` 后二次 `clearSnapshotTimers`。
- `messageSnapshotPolicy.ts` 写放大修正：≥4 MiB 大历史让 `opsLimit` 叠加最小脏字节门槛 `minDirtyBytesForOps = min(512 KiB, bytesLimit * 0.25)`（另设硬上限 `SNAPSHOT_HARD_OPS_CAP = 10_000` 防永不触发），消除「4991 条小 delta（仅几百 KB）触发 10.6 MB 全量重写」的 20~35× 写放大；≥4 MiB 的 `turn-end` 在未超硬字节上限时返回 `defer-quiet`（立即 `flush` journal 保崩溃安全，静默窗 50s 后由 `'quiet-compact'` 压实），保留 `reconciled` / `awaitFresh` / `evict` 优先级。

### 2.3 尾窗/切片读取与远程冷读调度防风暴
- `messageTailReader.ts`：共享 32 KiB raw `Buffer` 逆向逐对象边界扫描（ASCII 结构字节 `<0x80` 不受 UTF-8 跨块影响，`isEscapedRev` 处理奇偶反斜杠转义，单对象超 32 KiB 时用分片数组收集后一次拼接消除 O(N²) `Buffer.concat`），仅对完整闭合的对象切片解码 `JSON.parse`；尾扫前先扫未答 `permission`/`ask_user` 前缀。
- `sliceSnapshotWindowAsync`（`messageStoreRecovery.ts`）：流式跟踪 `depth` 与 `arrayDepth`（仅顶层数组解析键/逗号），支持 >256B 长 `id`（>1024B 上限防御），`beforeId` 未命中显式返回 `null` 由上层回退精确路径。
- `src/main/remote/coldReadScheduler.ts`（`ColdReadScheduler`，默认并发上限 `maxConcurrency = 2`）：
  - 前台读（`foreground`）严格优先于后台读（`background`，如 `session.digests`）；
  - `runShared(key, priority, task, subSignal)` 按订阅者独立挂载 `AbortSignal` 与 `refCount`：单个订阅者断连只减少 `refCount`，归零才 abort 共享任务并**同步从 `sharedFlights` 删除该 flight**（新订阅者不会复用已中止 flight）；出队执行前二次验戳。
- `src/main/remote/remoteHeavyReadGate.ts`（`RemoteHeavyReadGate`）：
  - 绑定连接级 `AbortController`（`remoteService` 的 4 处断连入口 `clearConns` / `clearConnsForLeg` / `closeClient` / 移除连接回调均调 `abortConn`/`abortAll`）；
  - 有界并发排队与背压准入（超限抛 `HeavyReadGateError(5003)`，不递增 `overLimitStreak`）；
  - `isConnClosedAbort(err, signal)` 对 `ColdReadAbortedError` **仅在本请求自身 `signal?.aborted === true` 时静默吞掉**，绝不因其他订阅者断连吞掉本连接 RPC 响应；`rpcSessionRoutes.ts` 与 `rpcRaceRoutes.ts` 共 7 条重型读路由显式转发 `(params, ctx)` 让 `ctx.signal` 透传到冷读层。
- `rpcSessionReadHandlers.ts` 与 `raceMessageReads.ts`：
  - `session.digests` 共享 flight 使用 `runShared`（键含 `hostId`、`sessionId`、`stamp`、`status`、`interrupted`、`contextWindow`、`branchSeedTokens`），`task` 内部回退全量冷读时**直接调 `sessions.readMessagesColdAsync` 而不重入 `defaultColdReadScheduler.schedule`**（消除 `maxConcurrency=2` 下嵌套重入永久死锁）。
  - `getMessages` / `getMessagesTail` 接入 `readSnapshotWindowAsync` 快路径，但设严格充要门控：`sessionGetMessagesTail` 在带 `refreshIds`/`refreshSettledOnly` 或 `forkSeedCount > 0` 时回退精确全量切片路径（确保 `-32602` 参数校验、`tailIds` 去重、缺失 ID 不进 `remainingRefreshIds`、2 MiB 拆批与 `refreshed` 数组契约不破）；`getMessages` 仅在小结果窗口（`win.total <= limit` 且无 `beforeId`/`offset`）且 `postStamp === preStamp` 时走快路径，其余走调度器保护的非驻留冷读，全程保留 3 次戳校验与 `5001` 契约。
  - `settingsProjection.ts` 与 `digestText.ts`：`oneLineDigest` / `firstTwoNonEmptyLines` 在原始索引上单遍折叠完整 JS `\s` 空白（含 `\u00A0` / `\u3000`）、惰性落单空格、代理对安全截断并 `detachDisplayText` 剥离父串（消除大段空白预切片丢正文及 `SlicedString` 钉住父串）。

---

## 三、Git / Worktree / 同步 FS 与分层内存进程泄压

### 3.1 分片代次、精确 `fresh` 穿透与安全闸保护
- `ChangeTracker` 全局 `diffCacheEpoch` 升级为 `ScopedEpochTable`（`src/main/util/scopedEpochTable.ts`，按 `canonicalPathKey` 分片 + 全局代次兜底，`getAnyMutationEpoch` 兼容旧标量读口，`diffEpochFor(root)` 供 `diffStatShared` / `diffStatDetailed` 使用）。
- `clearDiffCaches(roots?)`：传根列表时按 `canonicalPathKey` 规范化精确失效对应根缓存/在飞项并 `bumpScope(r)`，不传时全局清理；`listMerged({ fresh: true })` 清理主根、工作区根与 `linked` 根；`worktreeSignatureAsync` 改异步 `stat` 并在 `await` 后复核代次一致才写缓存。
- `session:changes-list` 三级 `fresh: true` 端到端穿透（IPC `shared/ipc.ts` → `preload/index.ts` → `session.ipc.ts` → `SessionManager` → `sessionLifecycleOpsCoordinator.changesList` → `changeTracker.listMerged` → `worktree.classifySessionChanges` 及 RPC `rpcWorktreeFsHandlers.ts`）：`fresh: true` 旁路 `changesListFlightGate` 与 `classifySessionChanges` 在飞合流，供显式手动刷新、外部变化、切进/回前台和回合收尾使用；revert/accept/undo 安全闸继续恒 `fresh: true` 现查且 fail-closed（守契约 116 / 717 / 738）。`worktreeMerge.precheck` 维持「不缓存已落定结果」红线（仅并发在飞单飞 + 写世代 `worktreeWriteEpoch` 隔离）。
- `worktreePendingSummary`（`sessionWorktreeCoordinator.ts`）：增加 5s 短 TTL 缓存（键含 `worktreeWriteState.epoch` + `rosterSig` + `pendingSummaryCacheGen`），写入缓存前强制校验 `ws.epoch === epoch && ws.activeWriters === 0 && gen === pendingSummaryCacheGen`（防缓存写入中途撕裂态与失效后回灌）；`rosterSig` 覆盖 `s.meta.id`、`wt.branch` 及每个 entry 的 `repoRoot`/`path`/`branch`/`baseBranch`/`baseCommit`（会话新建/删除/归档/迁移自动改变 `rosterSig` 使旧缓存失配），删除会话时主动 `invalidatePendingSummaryCache()`。
- 只读 git 通道统一：`worktreeMerge.ts` 中所有只读探测（`resolveBaseBranch`、`isMergedIntoBase`、`countCommitsAhead`、`precheckSingleEntry`、`runPendingSummary` 等）统一改走 `gitRead` / `gitReadOk` / `gitReadExact` / `gitReadRaw`（共享 `gitReadSemaphore(6)` 与只读环境隔离），写操作保留 `git`/`gitRaw`；与 `main` 的 `repoWriteGate.ts`（`withRepoWrite` 内包 `withWorktreeWrite`）和 `gitShipOps.ts`（`commitCheckoutUnlocked` 统一接管软链排除与 fail-closed）无缝合并。

### 3.2 历史补账双窗口门控（`historicalRecoveryGate.ts`）
- 持久化水位 `HistoricalRecoveryWatermark`（含 `stamp`、`rev`、`version`、`rootKey`、`baselineHash`、`nextTurnSeq`、`msgCount`、`lastMessageId`）落盘进台账 JSON，`changeTracker.persist()` 默认清除水位（仅 `setHistoricalRecoveryWatermark` 传 `{ keepHistoricalWatermark: true }` 保留），避免旧水位跨台账写入残留。
- `runGuardedHistoricalRecovery` 执行前捕获 `(diskFullStamp, rev, baselineHash, nextTurnSeq)`，在 `await` 扫描/水合结束后复核双窗口全部一致且 `hasUnsettledDiskWrites === false`，并且 `baselineHash !== null`（`canPersistBaseline`）才写水位；兼容 mock/未驻留单测的 `undefined === undefined`。
- 增量候选剪枝：Stage 2 收集 `shellNamedPaths` 后仅在 `shellPaths.length > 0` 时才调用昂贵的 `baselineChangedPaths`；`extractStaticPrefix` 在首段即含通配符（`lastSep <= 0`）时回退 `''`（保守全量匹配不丢根目录通配证据）；非通配目录候选同时合并精确桶与带 `/` 边界的目录前缀桶（避免目录名与文件 basename 撞名时漏扫 `dir/**`，也避免 `src/foo` 误配 `src/foobar.ts`）。
- 注：后续并行会话在同一 `historicalRecoveryGate.ts` 中继续扩展了 `ensureAndAwaitHistoricalRecovery`（审计修复 `audit_repair` 主动触发并等待宿主与同工作区 linked 子会话补账落定），两者职责正交并存。

### 3.3 ShadowGit 与 `slashService` 异步化
- `shadowGitFs.ts` 外拆 `ensureEmptyExcludesFileAsync` 与 `freeDiskBytes` 异步实现；`shadowGit.ts` 的 `gitArgv` 改异步（`empty-excludes` 在 `gitArgv` 保持 `requireHead = true`，在 `runCheckIgnore` 保持 `false`），`prepareShadowIndexLock` / `recoverFailedShadowIndexLock` 异步化（`shadowGitLock.test.ts` 同步更新）。**安全红线**：`hasSafeShadowParentChain` 原位保留在 `shadowGit.ts`（同步安全闸不降级），`PathStatMemo`（`src/main/util/pathStatMemo.ts`）仅用于 `shadowGitStaging.ts` 批量 staging 父目录去重。
- `slashService.ts`：
  - 缓存收敛为带容量上限与 TTL 的 `BoundedTtlEntries` 类（避开 P7 顶层无界 Map 门禁），`scanAll` 键包含 `engine`、规范化 `cwd`（含环境变量根维度）、`homedir` 与排序后的 `extraRoots`；`projectDirs` 与 `scanAll` 配 `slashCacheGen` 防失效后旧在途回灌。
  - `commands` 扫描在 `policy.hideAllScanned`（如 `omp`）下跳过非本引擎命令目录；`readHead` 通过 `open()` + `fh.read` 读取最多 8192 字节后用 `StringDecoder('utf8')` 解码并 `finally` 关闭句柄，再 `.slice(0, cap)`；文件与技能变更改走异步 `node:fs/promises`。
  - 失效联动：`skillService.ts` 在技能保存/安装/删除/提案应用后调用 `invalidateSlashScanCache`；`index.ts` 在 `session.changesInvalidated` 时按该会话 `cwd` 与工作区根精准失效（`routeSlashPrompt` 与 `localFileExpansionAllowed` 恒传 `fresh: true` 不吃缓存）。

### 3.4 分层内存与子进程泄压（`memoryPressureRelief.ts`）
- `perfBudgets.ts` 新增 `'main.managedChildCount': { warnCount: 12, criticalCount: 20 }`；`perfMonitor.ts` 的 `collectMainPerfSample()` 与 `sampleHeapPressureFallback()` 均实采 `managedChildCount`，支持 `'child process bloat'`（子进程数量膨胀）压力类型（注意区别于仅告警不触发 JS 堆回收的整机 `process bloat`）。
- `memoryPressureRelief.ts`：冷却按压力 `kind` 分桶（不再跨类型互吞冷却）；`MemoryReclaimer` 支持声明 `scopes` 并区分 `{ reclaimed, pending, queued }`（异步排队的 `pending` 不计入 `totalReclaimed` 虚报）；`startFallbackIfPerfLogOff` 依次评估两类压力。
- `index.ts` 注册 `idleAdapters` reclaimer 先于 `sessions` 执行：按 `level` 与 `IdleCap` 挂起可挂起的非焦点空闲适配器（`canSuspendAdapter` 统一经 `canSuspendAdapterCore`，含 60s `IDLE_CAP_MIN_GRACE_MS` 最小空闲宽限及 worktree 忙/seed 注入/回合重试 `hasExtraSuspendBlocker` 保护），`critical` 档调用 `standbyPool.drain()`（**不自增 `generation`**，不误杀并发在途 `start()` 的温备创建，仅清理池内空闲与挂起条目；`AntigravityAdapter.suppressStandbyRecycle()` 零分支设置位，压力挂起时通过 `StandbyPoolDetachable` facet 阻止回收回流温备池）。`antigravity` 空闲 TTL 调整为 10 分钟、`restartCost` 保持 `2`（避免 `restartCost = 1` 击穿 `SessionStartGate` 重进程启动闸）。

---

## 四、桌面事件投影、文件变更计数与渐进挂载

### 4.1 事务化批次投影（`chatStoreProjectionTx.ts`）
- `src/renderer/src/store/chatStoreProjectionTx.ts` 由 `desktopEventProjector.ts` 真实接入：符合 `isTxEligibleEnvelope` 的混合批次（含 `ui-batch`、`session.status`、`turn.started`、`turn.ended`、`user.echo`、`session.meta`、`models.update`、`modes.update` 等）在草稿上归约，批末**单次 `set()` 原子提交** `sessions` / `ui` / `pendingMessages` / `dispatchAcked`；单信封或无 `mutateUiBatch` 的替身 host 回落原有 `host.mutateUi`（保持既有单测与调用兼容）。
- **草稿期快照与到达序 `postCommitEffects`**：
  - `turn.started` / `turn.ended` / `user.echo` / `session.status` 在信封处理时刻基于 `draftUi` / `draftSessions` 捕获求值快照（如 `turn.started` 的 `freshUserBubble` 供 `anchorTurn`、`turn.ended` 的 `digestMismatch` 与 `planPreviewMsgId`），而全部 `activityLatestTurn` / `activityTerminalSessions` / `clearActivity` / `invalidateLiveTailIfActive` / `touchActivity` 读写统一排入 `postCommitEffects` 按**信封到达序**执行（消除同批 `[turn.started(2), text.delta, turn.ended(1)]` 迟到旧 `turn.ended` 误标终态）。
  - `touchHistory` 移到 `commitDesktopProjectionTx` 之前执行（保证 LRU 序先于 `postCommitEffects` 内的历史淘汰判断）。
  - `draftSessionBusy` 完整包含 `isBusyStatus(status) || sending[sid] || dispatching[sid] || dispatchAcked[sid]`，避免混批 `session.status('running')` 误重置 `turnStartedAt`。
- **交错纯流式合批（`pendingStreamBySession` / `flushSessionStream`）**：同批内交错到达的纯 `text.delta` / `thinking.delta` 按会话聚合缓冲后一次性 `applyOps`，将 `perfBudget.test.ts` 的 `applyOps` 从 `3200` 压回 `16`（单会话单次处理）；遇到任意非纯流式事件或 **`turnId` 变化**时先排空该会话缓冲区再 `touchActivity`（防止跨回合合并漏检前回合 `planDoc`），空 `text.delta` 不覆盖先前 `lastActivityEvent` 标签。依赖（`clearDispatchAckRecord`、`applyLiveTailOps` 等）经 `ProjectionTxDeps` 注入，避免模块依赖环（`check-deps` D7 零环）。

### 4.2 `fileToolTick` 对称集合差增量计数
- `src/renderer/src/store/fileToolTick.ts` 拆分为独立的轻量 Store `useFileToolTickStore`（不撑大 `SessionUiState` 23 字段与 `chatStore.ts` hub 体量，由 `sessionMemoryLifecycle.ts` 在会话移除时 `clearFileToolTicks` 统一回收，并导出测试重置口）。
- 在 `desktopEventProjector`（含事务提交后与单信封回落）、`hydrateSession`、`applySessionMessagesTruncated`、本地 `undoToMessage`（`chatStoreHelpers.ts` 的 `applyLocalUndoUi`）4 源统一推进：
  - 对 `put` / `patchTool` 按**对称集合差**判定 `wasEditish !== isEditish || wasSettledFile !== isSettledFile`（解析完整卡片字段，不依赖增量 patch 省略的 `toolKind`/`title`），`remove`/`truncate`（含 `afterId === null || afterId === ''` 全清空与反向尾 ID 匹配）直接递增。
  - **严禁**对 `progress.transcriptAppend` / `transcriptUpsert` 递增 tick——子代理流式输出每秒数十次 transcript 增量不再触发 `useChangedFiles` 重扫与 `sessionChangesList` IPC 风暴。
- `useChangedFiles.ts` 直接订阅 O(1) 的 `fileToolTick`（去掉每次任意 store 写都对整份 `messages` 跑 4~6 遍 O(N) 正则扫描）；`webAcceptStore.ts` 的验收基线/结算读取显式传 `{ fresh: true }`。

### 4.3 `MessageList` 渐进首屏挂载与跳转定位（含后续 `200b02276` 参数演进）
- `ChatView.tsx` 按 `[sessionId]` 用 `useMemo` 冻结 `hasRestoreRatio = chatViewScrollCache.restoreRatio(sessionId) != null`（与 `useStickToBottom` 进入时读一次的口径对齐）：进入时贴底整次访问恒 `false`（中途轻微上滚不会触发全量历史同步挂载风暴），进入时离底整次访问恒 `true`（滚回底部也不回弹卸载已挂载历史）。`StreamViewport` 仅在 `surface === 'main'` 时开启 `progressiveMount`。
- `MessageList.tsx` 采用 `mountState` 单元组（`{ sessionId, hydrated, start }`）+ render 期纯派生 `isReset`/`effectiveStart`（零 render 期 `setState`、零写 ref，合规 `hooks-guard` 与契约 856）：
  - `computeInitialStart(items)`：长度 `<= 40` 返回 `0`；无 pinnable 提问时兜底 `items.length - 40`，值域恒在 `[0, items.length - 1]`（绝不产生 `-1` 导致只剩最后 1 条且空闲补齐永不启动）。
  - 在 `sessionId` 变化或 `hydrated: false → true` 单向跃迁当帧同步按 `(hasRestoreRatio || highlightHit) ? 0 : computeInitialStart(items)` 计算 `effectiveStart`；同一生命周期内 `effectiveStart` 单调非增且对缩容取 `Math.min(mountState.start, targetStart)`（`undoToMessage`/截断折叠不越界空屏，搜索 `highlightId` 命中或滚底恢复不回弹）。
  - 空闲分批仅在 React 提交新 DOM 后（`useLayoutEffect` 检测同 `sessionId` 下 `effectiveStart` 真实递减）回调 `onMountedBatch`；`ensureMountedRef` 以 `flushSync` 同步锁存 `start = 0`。
  - **当前主干参数（`200b02276` 调优）**：首批延迟 200ms 避开 `.view-enter-fade`（160ms 纯透明度淡入，无 `translateY` 位移抖动）入场动画，批大小由 40 调整为 **12**，`requestIdleCallback` 超时 500ms 并用 `startTransition` 包裹更新；`StreamViewport` 对中间批次广播给 `QuestionPin` / `TurnRail` 的 `mountedBatchVersion` 做 250ms 节流（末批 `done` 与显式跳转立即冲刷）。
- 滚动与跳转闭环：
  - `useStickToBottom.acknowledgePrependScroll({ snapToBottomIfFollowing: true })`：仅在 `canFollow()` 时用 `writeBottom(el, false)`（`force = false` 不绕过位置归属闸，不硬拽正在拖拽滚动条的用户）；离底阅读态**不覆写**滚动基线（`lastWritten`/`prevScrollTop`/`prevScrollHeight`），交由 `useStickToBottom` 自身的前置高度补偿维持视口。
  - `StreamViewport` 将 `ensureMounted` 同时桥接给 `TurnRail` 与 `QuestionPin`；两者在 `jump()` 顶部先调 `onBeforeJump?.()`（中断跟随态）再调 `onEnsureMessageMounted?.()`（同步挂载全部前缀消除顶部占位）再量高滚动，`StreamViewport.handleJumpToTop` 自身不再重复调用 `onBeforeJump`/`stick.interrupt`（避免二次 `onPersist(el, false)` 与多余跳闪）。

### 4.4 切会话直出与渐进挂载按需触发（`1b773fdd6` / `0dbf28f05`）
用户报障「切到大会话正文一直抖、切过去还会闪一下」。定位为两层缺陷叠加：渐进挂载在首屏后**无条件后台空跑**前缀批次（静止停在底部也持续前插，分数高度反复整像素取整）、且切会话挂了透明度入场动画（异步水合阻塞期淡入到一半又换内容）。
- **切会话直出（`ChatView.tsx` / `styles/index.css`）**：主视图容器移除 `view-enter-fade`，并删除 `.view-enter-fade` 规则；切会话不再有入场淡入 —— 异步历史水合期间既不会出现「淡入半途换内容」的跳帧，也不触发合成层退阶闪变。`view-enter` 仍保留给 `NewSessionView` / `MissionControl` / `RaceView` 等无异步水合阻塞期的视图切换，`overlay-fade` 关键帧继续服务浮层。
- **渐进挂载改为按需触发（`MessageList.tsx`）**：前缀补挂改由顶部占位自身的可见性驱动，不再在首屏后无条件排队：
  - 双 `IntersectionObserver`：`600px 0px` 离屏预载边界与 `0px` 真实视口边界分开观察。单 observer 在 `[-600px, 0)` 与 `[0, rootHeight]` 之间穿越真实视口沿时不跨越任何 threshold、不重发回调，故必须拆两个；root 取 `scrollParentOf(占位)` 而非 `window`。
  - 触发判据 `placeholderDirect || (placeholderNear && !atBottom)`：**贴底态屏蔽 600px 预载区触发** —— 超短尾批在 1080p/1440p 首屏就落入预载区，静止贴底持续前插会让分数高度反复整像素取整，实测 DPR=1.0/1.25 下即表现为 ±0.5~1px 持续抖动；只有占位直接露出视口内，或用户离底上滑进入预载区时才前插。
  - 批大小分档：占位直露（拖滚动条到顶 / `Home` / 超短尾批）走 32 条加速批，离屏预载走 12 条常规批；推进走 `requestAnimationFrame` 逐帧让出，`requestIdleCallback(timeout 180ms)` 兜底。切会话 / 水合状态变化 / 前缀显隐变化时无条件清零旧可见性，防快速 A→B→A 切回时旧 `direct: true` 残留误触发首帧补挂。
  - 直露态让出判据加 **1px 亚像素余量**（`DIRECT_OVERSHOOT_EPS_PX = 1`）：`elRect.bottom < rootTop - 1 || elRect.top > rootBottom + 1` 才算「离开」，吃掉 1.25x/1.5x DPI 下亚像素取整把「刚好相交」判成「已离开」→ 让出 → 下一帧又相交的反复启停掉批。
  - 挂载窗口补 `seeded` 态与越界回退（`items.length` 收缩 / `undoToMessage` / 截断折叠不会算出越界起点），空闲分批仍只在 React 提交后由 `useLayoutEffect` 回调 `onMountedBatch`。
- **首帧贴底与恢复改同步（`useStickToBottom.ts`）**：数据变化跟随从 `useEffect` 改为 `useLayoutEffect`，首帧即在 paint 前写入 `scrollTop`（不再先上屏旧位置再跳一次），并补齐 `prevScrollHeight` / `prevClientHeight` 基线 —— 前插高度补偿与视口缩放判定拿到同帧真值，避免多算一次高度差把贴底误判成离底。
- **挂载批次广播补尾沿（`StreamViewport.tsx`）**：`mountedBatchVersion` 的 250ms 节流增加尾沿补发 —— 按需挂载中途停在 `done: false` 时，被节流的最近一批会在剩余窗口到期后补发一次（此前会一直停在上一个版本号，`TurnRail` / `QuestionPin` 偏移不更新）；`done: true` 与显式跳转仍立即冲刷，切会话时清悬挂定时器并复位节流基准。
- **贴底守卫边界收口（`644f3801a`，模式见 [BP-UI-036](../../bug-patterns/index.md)）**：`scrollToBottom()` 在 `scrollHeight < clientHeight` 时把 `lastWritten` 钳位 0 并回写 `onPersist`；提取 `resetUnscrollable` 统一复位不满一屏离底态（同步四条位置基准 + 清近底定时器），覆盖视口缩放、`touchend` 兜底与 `switchGuard` 到期三条零 scroll 事件路径；提取 `clearNearSettle` 在打断 / 跳转 / 贴底 / `resetKey` / 卸载统一取消 120ms 近底确认定时器。
- **回归锚点**：`src/renderer/src/components/MessageList.progressiveMount.test.tsx`（双 IO 边界驱动、贴底屏蔽预载、1px 亚像素余量变异击杀、切会话可见性清零）、`src/renderer/src/hooks/useStickToBottom.test.tsx`（首帧同步贴底、基线同步、`resetUnscrollable` / `clearNearSettle` 各路径）、`src/renderer/src/components/stream/StreamViewport.test.tsx`（尾沿补发与 `sessionId` 清理）。

---

## 五、移动端重连收敛、宿主隔离缓存与尾窗合并

### 5.1 宿主隔离 TTL 缓存（`mobileHostCaches.ts`）与刷新闸（`remoteRefreshGate.ts`）
- `mobile/src/services/mobileHostCaches.ts`：以 `hostId + '\0' + deviceId` 构成 `hostKey` 隔离缓存 `engines`（60s TTL）、`worktree.pendingSummary`（15s）、`session.warmUp`（30s，按 `sessionId`）与 `HomePage.createCache`（60s）。
  - `clearMobileHostCaches('host-reset')` 清空全部缓存与时间戳，`'reconnect'` 将时间戳置为 `-Infinity`（强制下轮刷新且兼容小时钟测试）。
  - 统一由 `remoteRefreshGate.ts` 的 `resetRefreshGate(reason)` 联动清理：`host-reset` 同时清空刷新在途与冷却并清理宿主缓存（接入 `setPairingTarget`、`unpair`、`onRevoked` 与 `resetHostSubStores`），`reconnect` 仅清冷却/TTL 而保留在途请求（接入 `client.onRefresh`）。
- `remoteRefreshGate.ts`：`refreshSessions` / `refreshDigests` 支持可选 `force?: boolean`（`force: true` 同时绕过在途单飞复用与 2s 冷却，`refreshAll` 收尾调 `refreshDigests(true)`）；自动 `refreshAll` 才允许复用在途单飞，`manual` 手动刷新独立发起；在途跟踪由裸计数器改为 `Set<Promise<boolean>>`（`host-reset` 时 `clear()`、`release` 时 `delete(p)`），旧宿主迟到的 `finally` 绝不会把新宿主计数误减为 0。
- 调用侧接入：
  - `visitSessionMarkRead` 不再在每次进出会话时无条件链式调 `refreshSessions()`（本机乐观未读账 + `markRead` 服务端 `session.updated` 推送对账）。
  - `useSessionEngines.ts` 接入 `mobileHostCaches` 60s `engines` 缓存（有新鲜可用清单时切会话 0 次 `engine.listAvailable`）。
  - `HomePage.tsx` `fetchPendingMerge(force = false)` 非强制时读 15s `pendingSummary` 缓存，手动下拉刷新 `handleManualRefresh` 显式传 `fetchPendingMerge(true)` 穿透；合流变更/完成（`onMergeChanged` / `onMergeFinalized`）主动失效 `pendingSummary` 缓存，回首页不残留旧待合流角标。
  - `useSessionMessages.ts` 的 `session.warmUp` 走 30s 按 `sessionId` 冷却门控；`SessionPage.tsx` 与 `WorkspaceFilesSheet.tsx` 在显式/外部/回前台/回合收尾刷新时传 `fresh: true`（`SessionPage` 的 `fetchSessionChangesNow` 用 `inFlight.pendingFresh` 粘性 OR 追踪，合并中的在途请求结束后以 `nextFresh` 补拉一次，不被 `fresh: false` 覆盖）。

### 5.2 尾窗合并与自动预热收紧（`tailWindowSync.ts` / `messageWindow.ts`）
- `tailWindowSync.ts` 引入覆盖 `drainTailRefreshBatches` 全周期的 `fullSyncPromise` 及配套字段 `fullSyncAllowsDrain` / `coveringDrainSeq` / `coveringDirtyCutoff` / `fullHeadStaleBeforeMs`：
  - 并发 `fullRefresh` 仅当 `coalesceWithFullHead !== false && !dirtyNeedsUpgrade && fullHeadPromise !== null && fullSyncPromise !== null && fullHeadStaleBeforeMs >= staleBeforeMs && (fullSyncAllowsDrain || !wantsDrain)` 时复用（`wantsDrain = p.allowDrain !== false`——修正 `!p.allowDrain` 把 `undefined` 误判为「不允许 drain」的默认值反转缺陷；非 drain 请求不把 `pendingDirtyCutoff` 写进 `coveringDirtyCutoff`，防并发需要 drain 的请求漏升级）。
  - `releaseFullSync` 严格按 `resetGen === ctrlGen && fullSyncPromise === syncPromise` 归属守卫清字段并无条件 `resolveFullSync?.(ok)`（含 `supersededByNewerReq` 早退与异常分支），绝不挂起复用方 Promise 或误清新请求字段。
- `messageWindow.ts` 的 `shouldAutoWarmOlder(w)` 收紧为**仅当存在缺口 `w.gap != null` 时返回 `true`**（不再因 `items.length < AUTO_WARM_WINDOW_MAX` 就在首屏后 900ms 自动后台连发多页 `session.getMessages`）；历史窗口无缺口时保持首屏尾部窗口（80 条），更早历史交由用户上滑按需加载。

---

## 六、终态侧车引用、磁盘身份戳与在途代次复核（2026-12-30 多轮审计收口）

### 6.1 终态大字段与延迟水合的引用边界
- 工具调用内容寻址引用（`diffRef` / `patchRef` / `textRef` / `inputRef` / `taskPromptRef` / `commandRef`）在 `applyToolCallPatch` 中只在值为渲染层桌面投影哨兵 `__inline__` 时才删除；真实侧车引用与存活的 `additions` / `deletions` 只在 patch 后已无任何 `diff` / `patch` 表示时清理，避免「清哨兵顺手删掉真实外置内容」与「`diff` ↔ `patch` 切换时统计提前丢失」。
- `projectMessagesForDesktop` 在零外置投影时直接复用入参数组，不再无条件 `slice()`（拷贝契约由各调用方自行持有）。
- 审批 / 提问延迟水合体（`resolveMessageBodyAsync`）回填 `options`；`TaskCard` 与 `ExecTranscriptModalHost` 用同步 `latestTargetRef`（身份 + 引用 + 消息对象 + 重试计数四重比对）拒绝旧在途响应，一旦发起新拉取立即失效已加载元信息，同 identity 重拉保留旧 entries 防空白闪烁；`UserBubble` 以 `selections === undefined` 判定待水合、富复制失败回退已水合纯文本；赛马泳道 `RaceLane` 同样以 `latestPendingRef` + 身份 / `requestId` / 消息修订护栏同时水合 `ui.messages` 与 `ui.pendingRequest` 并清 `bodyRef`（泳道内延迟审批可直接作答，属功能设计遗漏补齐）。

### 6.2 磁盘身份戳与冷索引 v2
- `sidecarCommon.formatFileStamp` 统一内容戳为 `m<ms>:<size>:i<ino>`（`FileStatStamp`），`messageStoreRecovery` / `messageJournalBuffer` / `messagePageReader` / `sessionSearchIndex` 全部改用它；冷搜索直接复用 `computeFileStampAsync` 的全量戳，不再二次拼装。
- `messageColdIndex` 升到 v2：新增 `snapIno` / `snapMtimeNs` 强校验（抗同毫秒同字节的原子替换），仅只读兼容 v1；删除失效索引前按 `ino` + `mtimeNs` 复核，避免删掉并发写入的新鲜索引；切片读取的 `expectedMeta` 同步携带身份字段。
- `messageStore` 的 `getAsync` / `getForDesktopAsync` 统一走 `messageStoreStats.snapshotStoreMessagesAsync`：驻留态零让出拷贝，冷载后复核 `deleting` / `deleteGen` / `states.get(id) === st`，并发淘汰或删除窗口返回空而不是已删数据。

### 6.3 用量台账代次与在途清理
- `SessionUsageLedgerCoordinator.dropCacheEntry` 清理该会话前缀的 `usageRowsInFlight`，`clearAll` 全清并 bump `clearGen`；冷缓存命中与写回前一律复核 `clearGen` / `dropGen` / 会话存在性。
- `SessionUsageAsyncCoordinator` 的 `usageStatsInFlight` 在 `dropCacheEntry` / `clearAll` 时清空并 bump `usageInFlightGen`；`inflightKey` 纳入代次与 `claudeAliasFingerprint()`，别名改价后不再误命中旧算价。

### 6.4 Git / FS / 日志底座
- `changeTrackerBusyFallback.scheduleUnlockConvergence`：保留 `shadow.whenRepoUnlocked` 方法绑定，30s 有界探针（探针不释放 `notifyKey`，真实解锁再补推一次），`finally` 内 `onUnlocked` 包 `try/catch`；忙态兜底的 `diffUnavailable` 改按 `touchedSize` / `baselineHash` / 引用拒绝原因收紧。
- `fsService` 把快照已见嵌套 `.gitignore`（cap 32 + 溢出标记）与未跟踪目录直下 `.gitignore` 的 `stat` 戳并入忽略缓存键，写缓存前复核 `epochOf`；`checkoutGitSnapshotService` 增仓级单调计数 + 32 槽环形事件表，只在当前仓受影响时 bump checkout epoch；`sessionGitState` 拆分 `slotRetries` / `epochRetries`。
- `logger.flushLogsSync` 新增 `processSurvives`：崩溃存活路径跳过已进入 `appendFile` 的在途分片防重复写，真正退出仍补写；`index.ts` 的 `uncaughtException` 传 `processSurvives: true`。

---

## 1.3.4 卡顿反馈定向治理（2026-12-30 · git 探测异步化 / 快照单飞 / 会话回收 / DSH 瞬态重试）

> 依据 2026-12-30 14:22–16:52 的性能日志反馈逐条复核落地，代码提交 `48ff4cc86` / `030042f62` / `2ddcdb977` / `f21dfa977` / `2847e178b` / `d2917a3c2`。

### A. git 探测链路异步化 realpath 与 expected-miss 判定收紧（`48ff4cc86`）
- `git:session-status` 同链路残留的 `realpathSync.native` 改为 libuv `realpath.native` 异步实现：`pathIdentity` 新增 `canonicalPathOfAsync` / `canonicalPathKeyAsync`，`workspacePaths` 补 `canonicalWorkspaceRootAsync`，解析失败回落输入原路径、空路径原样返回，校验与回落语义与同步版逐项对齐 —— 异步版丢回落会让工作区根校验静默通过或静默失败。
- `gitShipProbe` 增请求级 workspace 键记忆化并复用 `probeRepoInfo` 返回的 `checkoutTop`，worktree 条目查找保持「命中即停」短路语义，避免一次探测内对同一路径重复 realpath / stat。
- `gitRunner` 的 expected-miss 判定在 `--` 处截断、补齐 `--namespace` 等带值全局参数并拦截 config 写选项：此前真实失败可被误判成「预期空结果」静默吞掉，回退与变更清单随之丢数据。

### B. 影子 git 快照尾沿单飞与全局并发闸（`030042f62`）
- `ShadowGit.snapshot` 在快照风暴（`markPrompt` / `onTurnStart` / `scanTurnEnd` 连拍）下无请求级单飞与合并，同一 root 反复 spawn 采集。现按 root 增加尾沿单飞合并器：**1 个在飞 + 至多 1 个排队，后到调用必捕获自身抵达后的树态** —— 复用到达前的旧树会把新改动吞进旧快照，回退基线随之错位。
- 模块级子进程并发闸（上限 4）包裹全部 shadow git 子进程并置于互斥锁内部：满仓并发 spawn 会顶满 CPU，锁等待反过来放大队列，形成自激。

### C. 会话回收与用量种子缓存按成本与代次收口（`2ddcdb977`）
- `usageSnapshotFor` 的 `usageSeedCache` 升级为双戳记忆化（`stamp` / `stampB`）：冷态读入驻留与再次驱逐回冷态都命中缓存，切断 `store:sync-load` 与驱逐互踢形成的抖动环。
- `reclaimIdleAdapters` 真正按 `restartCost` 升序再按最近使用排序，warn 档最小空闲宽限由 15s 改为共享真源 `IDLE_CAP_MIN_GRACE_MS`，避免刚结束的重进程被立即回收再触发冷启动。
- 内存泄压为 `webBrowser` / `browser` / `computer` 补 `child process bloat` 作用域，低 V8 堆场景不再空转。
- `getLiveSnippet` 对未驻留会话直接返回 `undefined`，prompt 路径一次快照 `hasNativeRecovery`，消除未驻留会话同步冷载与 `await` 窗口内的切引擎竞态。

### D. DSH 控制面幂等命令瞬态重试（`f21dfa977`，契约 546 三文件同提交面）
- 裸 `ECONNRESET` / `EPIPE` 在 Node/undici 下以 `read ECONNRESET`、`write EPIPE`、`other side closed`、`terminated` 等形式出现，瞬态判别正则按真实文案锤定补齐，仍排除 HTTP 4xx/5xx 与非信封体。
- `/permission` 热切（`setMode` / `setPlanMode`）与启动期权限档同步显式开启 `retryOnTransportError`：遇单次瞬态 transport 失败重试一次，仍失败则 fail-closed 上抛，严禁把 4xx 语义失败当瞬态重试。

### E. 性能日志归因与通道预算口径（`2847e178b` / `d2917a3c2`）
- `scenarioOf` 补 `composer.expand slow`、`quick-zoom-stream-summary`、`searchHighlight-end`、`event loop stall profile`、`managed interval failed`、`managed child cleanup failed` 等已落盘但未归因的签名，避免持续慢事件伪装成通用时间线。
- `buildIncidents` 把 `child process bloat` 纳入 `process-bloat` 标签，热路径汇总认读 `latencyMs`，渲染层补输入延迟计数与峰值（缺失 / 字符串 / 负值 / 空集边界均有用例）。
- `title:generate` 显式 `warnMs` 15s 对齐外部 HTTP 端 15s 超时；`session:changes-list` 归入 `long-async` 并注明对齐 `git:session-status` 第二阶段 2s 目标预算。

### F. 定向验证（按契约 417 未跑全量）
- `npx vitest run src/main/worktree/gitRunner.test.ts src/main/worktree/gitShip.test.ts src/main/util/pathIdentity.test.ts src/main/engine/shadowGit.test.ts src/main/engine/SessionManager.raceContext.test.ts src/main/engine/SessionManager.usageSeed.test.ts src/main/engine/dsh/DshAdapter.permission.test.ts src/main/system/perfLogAnalysis.test.ts src/shared/channelPerfPolicy.test.ts` → **9 文件 / 108 例通过（1 例跳过）**。
- 六笔提交的 `repo-pii` 与 `lint-guard --staged` 钩子全部通过；`gitRunner.test` 覆盖 `--` 边界、`gitRawWithInput` 与超时路径，`shadowGit.test` 覆盖并发收敛与尾沿捕获最新改动。

---

## 沉淀契约索引

- **契约 903（`docs/agents/browser-computer.md`）**：内置 MCP 全引擎网关直连租约与凭据隔离契约。
- **契约 904（`docs/agents/browser-computer.md`）**：直连 MCP 回环代理绕过（`NO_PROXY`）与客户端超时预算（`MCP_TOOL_TIMEOUT` / `tool_timeout_sec` / Pi `timeout`）契约。
- **契约 905（`docs/agents/session.md`）**：消息库 journal 重置退避、流式快照与淘汰代次保护（`evictGen`）契约。
- **契约 906（`docs/agents/remote.md`）**：远程冷读调度非重入与连接级断连隔离（`ColdReadScheduler` / `RemoteHeavyReadGate`）契约。
- **契约 907（`docs/agents/worktree.md`）**：变更 diff 缓存分片代次、三级 `fresh` 穿透与历史补账双窗口水位契约。
- **契约 908（`docs/agents/session.md`）**：桌面事件批事务到达序（`chatStoreProjectionTx` / `fileToolTick`）与渐进挂载锁存契约。

---

## 关键文件索引

| 领域 | 主要文件 |
| --- | --- |
| MCP 网关与直连租约 | `src/main/infra/builtinMcpHttpGateway.ts`、`src/main/engine/mcp/SessionMcpRouter.ts`、`src/main/engine/mcp/directMcpLease.ts`、`src/main/engine/mcp/builtinMcpProjection.ts`、`src/main/engine/antigravity/antigravityMcpSession.ts`、`src/main/engine/builtinMcp.ts` |
| 插件与适配器声明 | `src/main/engine/plugins/`（`types.ts` 及 `antigravity` / `claude` / `codex` / `pi` / `opencode` / `dsh` / `omp` / `kimi` / `acp` 插件文件）、`src/main/engine/claude/resolveClaude.ts`、`src/main/engine/codex/{CodexAdapter,codexWire}.ts`、`src/main/engine/pi/{PiAdapter,piMcp}.ts`、`src/main/engine/antigravity/AntigravityAdapter.ts` |
| 环境变量与工具原语 | `src/main/util/{loopbackProxyEnv,atomicFile,digestText,epochFlightCache,scopedEpochTable,pathStatMemo}.ts`、`src/shared/syncCoalescer.ts` |
| 存储与伴生索引 | `src/main/engine/{messageStore,messageStoreRecovery,messageTailReader,messageJournalBuffer,messageMetaIndex,messageStoreStats,messageUnsettledIndex,messageSnapshotPolicy}.ts`、`src/main/engine/session/{sessionSearchIndex,sessionPersistenceHelpers}.ts` |
| 远程冷读与背压 | `src/main/remote/{coldReadScheduler,remoteHeavyReadGate,remoteService,rpcSessionReadHandlers,rpcSessionRoutes,rpcRaceHandlers,rpcRaceRoutes,raceMessageReads,settingsProjection,rpcWorktreeFsHandlers}.ts` |
| Git / Worktree / 泄压 | `src/main/engine/{changeTracker,changeTrackerHistorical,changeTrackerList,changeTrackerLedgerCodec,shadowGit,shadowGitFs,shadowGitLock,shadowGitStaging,shadowGitGc,sessionRehome}.ts`、`src/main/engine/session/{historicalRecoveryGate,sessionStartGate,sessionRuntimeLifecycle,sessionWorktreeCoordinator,sessionLifecycleOpsCoordinator,sessionCoordinatorAssembly}.ts`、`src/main/slash/slashService.ts`、`src/main/extension/skillService.ts`、`src/main/system/{perfMonitor,memoryPressureRelief}.ts`、`src/shared/perfBudgets.ts` |
| 桌面投影与渲染 | `src/renderer/src/store/{chatStoreProjectionTx,desktopEventProjector,fileToolTick,chatStoreHelpers,chatStoreSessionActions,sessionMemoryLifecycle,webAcceptStore}.ts`、`src/renderer/src/components/{MessageList,ChatView,QuestionPin,TurnRail}.tsx`、`src/renderer/src/components/stream/StreamViewport.tsx`、`src/renderer/src/components/workspace/useChangedFiles.ts`、`src/renderer/src/hooks/useStickToBottom.ts` |
| 移动端 | `mobile/src/services/mobileHostCaches.ts`、`mobile/src/store/{remoteRefreshGate,remoteStore,tailWindowSync,interruptedTasks}.ts`、`mobile/src/pages/{messageWindow,HomePage,SessionPage}.tsx`（`messageWindow.ts`）、`mobile/src/pages/session/{useSessionEngines,useSessionMessages}.ts`、`mobile/src/components/workspace/WorkspaceFilesSheet.tsx` |
| 身份戳 / 终态侧车 / 底座兜底 | `src/main/engine/{sidecarCommon,messageColdIndex,transcriptSidecar,messageBodySidecar,changeTrackerBusyFallback}.ts`、`src/main/fs/fsService.ts`、`src/main/worktree/{checkoutGitSnapshotService,sessionGitState}.ts`、`src/main/log/logger.ts`、`src/main/engine/session/{sessionUsageLedgerCoordinator,sessionUsageCostAsync}.ts`、`src/renderer/src/components/{TaskCard,ExecTranscriptModalHost}.tsx`、`src/renderer/src/components/race/RaceLane.tsx` |

## 测试锚点与验证记录

### 主要测试锚点
- **MCP 网关与直连投影**：`src/main/engine/mcp/directMcpGateway.test.ts`（凭据代次水位/跨 server 拒收/`policyDisabled` 热禁用与 `isRevoked` 同步、Claude `legacyPath` 所有权与写后撤销双检清理、4 投影器保留名过滤/超时/零 argv 凭据、`AntigravityMcpSession` 竞态与抛错吊销、真实 `BuiltinMcpHttpGateway` 直连路由 401/405/`server/discover` `-32601`/`notifications/cancelled` 忽略 `claimedSid`/`policyDisabled` 200 `isError`）；`src/main/engine/cliSpawnBoundary.test.ts`（`NO_PROXY` 跨平台出口）；`src/main/engine/engineAdapterFacet.test.ts`（`McpAccessSyncable` / `StandbyPoolDetachable` 能力面白名单）；`src/main/engine/plugins/claude.plugin.test.ts`、`src/main/engine/builtinMcp.test.ts`。
- **存储、冷读与索引**：`src/main/engine/messageStoreColdRead.test.ts`（`ColdReadScheduler.runShared` 中止即摘表与 `isConnClosedAbort` 自身信号核验、`MessageMetaIndexStore` preload 并发写/删与 dispose 刷盘、Unicode 空白 `digestText`、`sliceSnapshotWindowAsync` 嵌套深度/长 ID/`beforeId` 未命中、`sweepStaleUndoBackups`、`bgFallbackSettled` 未结算索引、历史恢复双窗口水位与 `baselineHash === null` 拦截、门控确定性验证 `evictGen` 交错与 `shouldArmJournalFlushTimer`）；`src/main/engine/messageStore.test.ts`、`src/main/engine/messageSnapshotPolicy.test.ts`、`src/main/util/atomicFile.test.ts`、`src/main/engine/session/sessionRuntimeLifecycle.test.ts`、`src/main/system/memoryPressureRelief.test.ts`。
- **Git / ShadowGit / 斜杠**：`src/main/worktree/gitRunner.test.ts`（只读信号量并发上限 6 与写路径隔离）、`src/main/worktree/WorktreeMerge.test.ts`、`src/main/engine/changeTracker.historicalRecovery.test.ts`、`src/main/engine/changeTracker.test.ts`、`src/main/engine/shadowGit.test.ts`、`src/main/engine/shadowGitLock.test.ts`、`src/main/extension/skillService.proposal.test.ts`、`src/main/slash/slashService.*.test.ts`。
- **桌面投影与渐进挂载**：`src/renderer/src/store/chatStoreProjectionTx.test.ts`、`src/renderer/src/store/desktopEventProjector*.test.ts`、`src/renderer/src/components/MessageList.progressiveMount.test.tsx`（`200b02276` 新增）、`test/perf/perfBudget.test.ts`（流式 `applyOps` 1 pass/session 预算）、`test/conformance/engineCompatibilityBypass.test.ts`（禁止 `as never`/`as unknown as` 测试类型旁路抬基线）。
- **移动端缓存与同步**：`mobile/src/store/mobileCacheAndGate.test.ts`（宿主隔离、`host-reset` vs `reconnect`、manual 不复用 automatic、`allowDrain` 缺省不反向复用）、`mobile/src/store/tailWindowSync.test.ts`、`mobile/src/store/remoteStore.approvalsReconcile.test.ts`、`mobile/src/pages/HomePage.pendingMerge.test.tsx`、`mobile/src/pages/SessionPage.onDemandScroll.test.tsx`。
- **身份戳 / 终态侧车 / 底座兜底**：`src/main/engine/messageStore.test.ts`（含 `m<ms>:<size>:i<ino>` 戳断言）、`src/main/engine/messageStoreColdRead.test.ts`、`src/main/engine/changeTrackerBusyFallback.test.ts`（同步抛错、挂死探针与并发去重的类实例桩）、`src/renderer/src/components/TaskCard.deferredTranscript.test.tsx`、`src/renderer/src/components/race/RaceLane.test.tsx`（延迟审批水合 / 0 选项纯文本 / 旧响应不覆写新修订）、`src/main/engine/SessionManager.usageRowCache.test.ts`、`test/perf/messagePageBudget.test.ts`。

### 验证结果（按契约 417 未跑全量）
- **类型与静态门禁（合并终态 `367167fe8`）**：`tsconfig.node.json`、`tsconfig.web.json`、`mobile/tsconfig.json`、`test/tsconfig.json` 四套非增量 `tsc --noEmit` 全部 **0 错误**；提交钩子 `repo-pii` 与 `lint-guard --staged` 正常通过；`hooks-guard`、`check-deps`（0 环、无新增违规）、`arch-budget-guard`、`perf-hygiene-guard`、`rpc-wire-parity-guard`、`arch-hub-guard`、`check-engine-literals` 在各自审查轮次通过。
- **接缝包回归（`run-seam-tests.mjs`）**：命中 13 个接缝包 / 204 个测试文件，首轮 202/204 文件、3200/3203 用例通过；唯一失败的 `perfBudget.test.ts`（流式合批退化）与 `engineCompatibilityBypass.test.ts`（测试类型旁路）修复后复验 8/8 文件（63/63 用例）全绿。
- **当前主干复核（写文档时实测）**：`directMcpGateway.test.ts`、`messageStoreColdRead.test.ts`、`chatStoreProjectionTx.test.ts`、`mobileCacheAndGate.test.ts`、`cliSpawnBoundary.test.ts` 5 文件 **43/43 用例全部通过**。
- **本轮收口（2026-12-30 提交前实测，按契约 417 未跑全量）**：定向 9 文件 **156/156** 用例、外拆 `snapshotStoreMessagesAsync` 后 `messageStore` 两文件 **79/79** 全绿；`hooks-guard` / `arch-budget-guard` / `perf-hygiene-guard` / `git-spawn-boundary-guard` / `check-reuse` 全部 OK；`tsconfig.node.json` / `tsconfig.web.json` / `mobile/tsconfig.json` 非增量 `tsc --noEmit` **0 错误**；`npm run lint` 通过（未新增违规）；`scripts/perf-hygiene-baseline.json` 与 `HEAD` 零差异。

## 待用户实测（真机 / 真实 CLI 链路）

1. **Antigravity (`agy`) HTTP MCP 真回合长等待与取消**：在 `agy` 会话中触发 `>125s` 的内置 MCP 工具调用并手动停止，确认不被 CLI 侧默认超时提前掐断且取消能即时中止工具；多会话并发时互不串台。旧版不支持 `mcpCapabilities.http` 的 `agy` 自动回退 stdio。
2. **Codex / Claude 直连 MCP 与外部 MCP 共存**：启动 `codex` 会话调用内置浏览器/终端 MCP，确认命令行参数中不含明文 Bearer 凭据（`ps` 仅见环境变量名）且长工具调用不早超时；`claude` 会话在 `settings.json` 配了较小 `MCP_TOOL_TIMEOUT` 时观察日志告警；仅配置外部 MCP、关闭全部内置 MCP 时确认外部 MCP 与 `legacyPath` 正常加载且退出后不被删除。
3. **高内存/多子进程压力泄压**：同时开启多个大历史会话与多引擎后台任务，观察 `perf.main` 日志中 `child process bloat` / `memory pressure` 触发 `idleAdapters`（含温备池 `drain()`）先于 `sessions` 挂起空闲适配器，主进程 `largeObjectMb` 与 `heapUsed` 不再出现分钟级 +200 MiB 尖峰。
4. **手机端重连与切宿主**：手机 PWA 断网重连后观察 30~50s 内 RPC 次数显著下降、无后台自动翻页狂拉 `session.getMessages`（仅在存在窗口 `gap` 时补缺口），手动下拉首页立即刷新待合流角标；解绑后重新配对另一台桌面不出现新宿主首轮列表/摘要被旧 2s 冷却吞掉。
5. **桌面超长会话渐进挂载**：打开 500+ 条消息会话，验证首屏快速上屏、轻微上滚不触发整表同步挂载、`QuestionPin` / `TurnRail` 点击定位准确不漂移、回退消息后上方不出现空屏。
6. **本轮收口场景**：影子仓忙态下打开变更列表（`git` 子进程持锁）应在锁释放后自动收敛而非停在忙态；反复切回长历史会话与展开 ⤢ 大窗不应闪旧内容或旧转录；打开带 `bodyRef` 的审批 / 提问（含赛马泳道、0 选项纯文本）应可直接作答且有失败 toast；执行 `undo` 与切到用量统计页不应出现旧行回流或空白。
