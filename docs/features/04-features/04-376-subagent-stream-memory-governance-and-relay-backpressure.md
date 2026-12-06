# 4.376 子代理过程流 V8 堆 OOM 根治与中继出站背压（旧版 `.output` 轮询结构化重写 · 全文回退与有界进度行解耦 · `progress.tail` 快照语义 · 中继两级背压与远程指纹去重 · 契约 778 / 779 / 780）

## 1. 用户诉求与现场

用户报「程序刚才为啥自己退出了？」。系统日志（`journalctl`）给出确定结论：**2026-12-06 19:07:33 Electron 主进程 V8 JavaScript 堆耗尽崩溃**，不是 OS OOM、不是用户操作、不是渲染层崩溃：

- `19:07:33` 连续两次 `Mark-Compact (reduce) 3298.3 (3306.7) -> 3298.3 (3306.5) MB ... last resort; GC in old space requested`（几乎零回收）。
- `19:07:33.972964` `ERROR:electron/shell/common/node_bindings.cc:195] OOM error in V8: CALL_AND_RETRY_LAST Allocation failed - JavaScript heap out of memory`。
- `kernel: traps: cyberslots[PID] trap int3` —— V8 自毁式中止。
- 用户于 `19:12:34` 重启。

主进程日志（`main-2026-12-06.jsonl`）给出的崩前 3 分钟曲线：

| 时刻 | heapUsed | rss | 备注 |
|---|---|---|---|
| 19:04:12 | 328.2 MB | 519.2 MB | 正常基线，常驻 12 个会话 |
| 19:04:15 | — | — | Claude 会话 `eb31f21f` 恢复并发 prompt |
| 19:05:44–19:06:12 | — | — | 该会话连开 **7 个子代理**，逐个 `subagent output polling started` |
| 19:06:12 | 896.8 MB | 1130.1 MB | — |
| 19:07:12 | 2737.5 MB | 3013 MB | 常驻消息总量反而降到约 102 MB |
| 19:07:30 | 3287.8 MB | 3548.7 MB | 3 秒后崩溃 |

同窗口 `externalMb` 只有 `22.8–26.2 MB`、`messageStore` 常驻消息总计约 102 MB —— 说明 3 GB 不是消息库正常驻留对象，而是**主进程 JS 堆里被钉住、GC 无法回收的历史大字符串**。

## 2. 判据：功能设计遗漏 3 处 + 纯代码 bug 2 处

- **功能设计遗漏 ①（旧版 CLI 过程流回退通道）**：`--forward-subagent-text` 只在较新 Claude Code 上可用，旧版只能读 CLI 自己写的 `.output`；这条回退通道设计时只规划了「按块读文件、每行当文本喂卡」，从未规划结构化解析、跨块残行、UTF-8 边界、单飞与代际、终态排空 —— 于是私有会话 JSONL（含 `api-request-blob` / 附件 / Base64 截图）被原样灌进用户可见过程流。
- **功能设计遗漏 ②（`progress.tail` 写入语义两处不一致 · 收口）**：`ToolCardRegistry` 的注释与实现明确「数组 = 该字段的**完整快照**、整值替换」，而 `messageFoldHelpers.mergeToolContent` 却把每帧快照当**新增行**追加并封顶 200 —— 同一交互两条入口只规划了其中一条，20 行滑窗被重复约 10 倍，直接放大消息快照、journal 与 IPC / RPC 投影。
- **功能设计遗漏 ③（中继出站背压只规划了画面帧）**：`relayLeg.sendBinary` 早就有 256 KB 高水位，普通文本帧 `sendRaw()` 却完全没有上界；慢连接 + 合法大正文（子代理转录整体替换帧）可无界排队。
- **纯代码 bug ①（V8 字符串父串保留，登记 `BP-ENG-042`）**：`card.textBuf += text` 后取 `lastLine(card.textBuf.slice(-8192))` 存进 `tail` / `events` / `lineText` —— V8 的 `SlicedString` / `ConsString` 让每条只显示几十字节的尾行**各自钉住一整份当时体量的扁平化全文**，40 条 tail 就是 40 代父串，GC 无从回收。
- **纯代码 bug ②（远程签名全量序列化驻留）**：`TaskProgressCoalescer.entrySignature` 对每条转录条目做整条 `JSON.stringify` 并长期缓存在 `sentByCard`（上限 200 张卡），等于在堆里再复制一份全量正文。

判据结论：OOM 不是「V8 GC 失效」也不是「消息库预算不够」，而是上述三条功能缺口 + 两处实现缺陷叠加，把约 62.5 MB 磁盘输入放大成 3.3 GB 不可回收堆。

## 3. 证据链（同版本二进制实测）

7 个 `.output` 实为指向 `~/.claude/projects/<...>/subagents/agent-*.jsonl` 的符号链接，崩前累计约 **62.53 MB**（单文件 4.85–12.75 MB），其中含图片 tool result 的 Base64 与单行 1.88 MB 的 `api-request-blob`；`eb31f21f` 消息快照里 7 张子代理卡的 `progress.tail` 全部打满 200 行、唯一行只有 30–35 条（约 10 倍重复）。

用**同版本 Electron 二进制**（`ELECTRON_RUN_AS_NODE=1 <app> --expose-gc`）复刻同一条调用序列：

| 实验 | 输入 | 强制 GC 后驻留 |
|---|---|---|
| 现行写法（大全文切片进 `tail[40]`） | 7 卡共 35 MB，丢弃 `textBuf` 只留 tail | **1704.56 MB**（`large_object_space` 1702.4 MB） |
| 剥离父串后再存尾行 | 同上 | **12.26 MB** |
| 逼近现场量级（每卡 8.75 MB、60 次增量） | 61.25 MB | 12.2s 后复现同款 `Mark-Compact ... last resort` + `CALL_AND_RETRY_LAST` 崩溃 |

结论可判定：**是切片父串保留，不是「GC 跟不上分配速度」**。

## 4. 实现

### 4.1 通道止源：原生转发可用时不再读私有文件

- `src/main/engine/claude/ClaudeAdapter.ts` 把 `claudeSupportsForwardSubagentText(cliEntry)` 缓存成 `forwardSubagentText` 并注入 `ClaudeSubagentsHost.supportsForwardSubagentText`（spawn 参数同源，不再二次探测）。
- `src/main/engine/claude/claudeMessageRouter.ts` 的异步子代理回执分支新增门禁：`outputFile && canReadOutputFile !== false && !isForwardSubagentTextSupported()` 才启动轮询 —— 现代 CLI 只有原生帧一条通道，从根上消灭「私有 JSONL 混入 + 双通道互踩」。
- `src/main/engine/claude/claudeSubagents.ts` 的 `startOutputPolling` 再设一道同源门禁（防未来新增调用点绕过）。

### 4.2 有状态轮询器（新增 `src/main/engine/claude/claudeOutputPoller.ts`）

旧版 CLI 必须保留过程流，因此把「读文件」重写成有状态机：

1. **单飞 + 代际**：`inFlight` 保证同一张卡同时只有一次读盘；`generation` / `stopped` 令牌让「停表或重开后迟到的异步 resolve」一律作废，不写 offset、不提交 carry、不推 UI 帧。
2. **UTF-8 与残行**：`StringDecoder('utf8')` 流式解码 + `carry` 行缓冲，多字节字符跨 256 KB 读块不碎；终态 `stopAndDrain()` 先等在途、再按停表时刻 `stat.size` 读尽未读 EOF（`Number.POSITIVE_INFINITY` 预算），最后冲刷 `carry` 与 decoder 残帧 —— 最后一条无换行记录不丢。
3. **单行预算与恢复**：普通行上限 `OUTPUT_POLL_MAX_LINE_CHARS = 256 KiB`，命中即丢弃并置 `discardUntilNewline`，只在**下一个换行**恢复（不会把 50 MB 坏行的尾段当成新行）；但 JSONL 里 `type/role === 'assistant'` 的记录放宽到 `OUTPUT_POLL_MAX_ASSISTANT_LINE_CHARS = 16 MiB` —— **噪声防护不得误杀合法子代理结论**（契约 154 / 225）。
4. **JSONL 模式锁定**：路径以 `.jsonl` 结尾，或未锁定的流里第一次出现**合法 JSON**（对象 / 数组 / 字符串 / `null` / 布尔 / 数字原始值）即锁定 `mode = 'jsonl'`；锁定后任何坏行、数组、原始字面量都不再回落纯文本，堵住「首行是 `["SECRET"]` 或 `"SECRET"` 就被当纯文本放行」的泄漏。
5. **回卷与锚点**：`stat.size < offset`、inode 变化、或 32 字节 `tailAnchor` 与 `offset - anchorLen` 处内容失配 → 回卷到 0 并清 `snapshotEnd`（drain 中途换文件也读新文件自身 EOF），同时回调 `onReset` 通知消费侧清旧缓存。
6. **停表即清**：`stop(flush)` / `stopAndDrain()` 清 timer、carry、decoder、anchor 并删条目。

### 4.3 行级方言解析（新增 `src/main/engine/claude/dialect/polledOutput.ts`）

G6 单点解析边界：`parsePolledJsonlLine` 只放行 `type === 'assistant'` 记录里的 `text`（`trimEnd` 后非空、非 data-URI Base64）与 `tool_use`（渲染成 `↳ <name>`）；`api-request*` / `attachment` / `user` / `system` / `isMeta` / 数组 / 原始值 / 截断坏行一律不产出记录。`isNoisyOutputText` 拦 `data:<mime>;base64,<128+ 字符>`。

### 4.4 全文回退与有界进度行解耦（`src/shared/text.ts` + `subagentStream.ts` + 双引擎）

- `src/shared/text.ts` 新增三个共享原语：
  - `detachDisplayText(text)`：按码元分块（2048）用 `String.fromCharCode` 重建字符串，切断 `SlicedString` / `ConsString` 父指针，且**不像 UTF-8 编解码那样篡改孤立代理项**；
  - `cutDetachedText(text, max)`：`cutText` + 立即剥离父串（进度行 / 事件标题长期驻留用）；
  - `appendBoundedTailWindow(prev, incoming, maxUnits)`：入参先做尾段裁剪并剥离父串，再并入有界滚动窗口（永远不对无界累积缓冲 `slice`）。
- `src/main/engine/subagentStream.ts`：`buf` 与 `lineText` 全部改走上述原语；新增 `resetLineState()`（清 `lineText` / `lineAt` 并取消挂起的 `linePending`，供回卷用）与 `flushPendingLine()`（`close()` 与排空停表共用，绝不静默丢掉最后一次 `setLine`）；`consumeSubagentFallbackText` 只在无结构化主结果时按需 `join('')` 一次并立即清空数组。
- `src/main/engine/claude/claudeSubagents.ts` / `claudeWire.ts`：`ClaudeSubagentCard` 的 `textBuf: string` 拆成 `fallbackChunks: string[]`（只 push、不切、不扁平化，供终态兜底摘要）+ `progressLineBuf`（有界滚动窗口，供进度行）；`tail` / `events.title` / `events.detail` / `thinkBuf` 一律经 `cutDetachedText` / `appendBoundedTailWindow`。
- `src/main/engine/codex/codexSubagents.ts` / `codexWire.ts`：同型改写（`fallbackChunks` + `progressLineBuf`，`thinkBuf` 走有界窗口），消除 Codex 子代理同款父串保留。

### 4.5 契约 512 单一写者与回卷清账（`claudeSubagents.ts`）

- **写者粘滞**：`pushSubagentLine(..., writer: 'forward' | 'poll' | 'notice')` —— 一旦收到 `forward` 就永久接管并停掉在途轮询，滞后 `poll` 写入直接拒收；`notice` 不抢资格。进度行槽位始终只有一个写者。
- **终态排空**：`handleTaskNotification` 在「无引擎 `summary` + 轮询在跑」时先 `drainingTaskNotifications` 去重、`await stopAndDrain()` 排空，再复核 `card` 引用与 `isDisposed()` 才收卡；取消 / 会话销毁路径同步清理在途排空。
- **回卷清账**：`handlePolledReset` 清 `fallbackChunks` / `progressLineBuf` / `tail` / `events`，置 `tailResetPending` + `polledLineCleared`，并 `stream.resetLineState()` —— 截断重写后旧文件内容不进最终摘要、不进可见过程行。
- **收卡统一冲刷**：新增 `closeCardStream()`，在 `finalizeTaskNotification` / `settleOpenForegroundSubagentCard` / `cancelOpenSubagentCards` / 排空停表四处复用：先 `flushPendingLine()`，有未消费 `tailResetPending` 时补发一帧 `tailReset`；`cancelOpenSubagentCards` 对已清行的卡改走 `phase: 'cancelled'` 并计入 `preCanceled`，防止随后 `cancel-all` 从内核缓存把旧 `line` 写回复活。

### 4.6 `progress.tail` 快照语义与瞬态标记（契约 779）

- `src/shared/domain/session.ts` 的 `progress` 新增两个**瞬态提示**字段：`tailMode?: 'append' | 'snapshot'` 与 `tailReset?: boolean`。
- `src/shared/messageFoldHelpers.ts`：
  - `mergeSlidingTail(prev, next, maxLen, mode, tailReset)` —— `snapshot` 走**最长前后缀重叠**去重（20 行滑窗不再 10 倍膨胀），`append` / 缺省走真追加（**不吞掉合法重复句**），`tailReset` 先丢旧 tail；无新增行返回 `prev` 原引用（零 op）。
  - `stripProgressTailMode(content)` 在首次 `tool.upsert` 落库、终态帧、合并结果三处统一剥除 `tailMode` / `tailReset`；`tailReset` 同时清掉陈旧 `progress.line`。
- `src/main/engine/claude/claudeSubagents.ts` 的生产帧显式携带 `tailMode: 'snapshot'`（滑窗快照）+ 必要时 `tailReset: true`；`src/shared/messageFold.ts` 新卡路径与 `mergeToolContent` 空帧路径同样过 `stripProgressTailMode`。

### 4.7 中继出站两级背压（契约 780）与远程指纹去重

- `src/main/remote/relayLeg.ts`：`RAW_EVENT_HIGH_WATER_BYTES = 4 MiB` / `RAW_CRITICAL_HIGH_WATER_BYTES = 32 MiB` 两级水位。4–32 MiB 之间**只丢弃可被下一帧覆盖的无状态推送**（当前白名单仅 `device.metrics`；非 relay 帧且无 `id`）；`terminal.data`、`session.taskProgress`、`session.turnEnded`、`session.invalidate`、RPC 应答与控制帧一律照常发送 —— 追加型流一旦丢弃就是**永久缺字**。≥32 MiB 直接 `terminate()` 触发断线重连，由既有 `session.sync` 全量对账恢复。告警 5s 节流。
- `src/main/remote/taskProgressCoalescer.ts`：`entrySignature` 换成 `entryFingerprint`（双 32 位滚动哈希 + 各字段长度，覆盖 `toolCallId` / `ts` 等全部远端投影字段），**零大串 `JSON.stringify` 分配、零长正文驻留**；`pushTaskProgress` / `pushInvalidate` 返回 `false` 时不写 `sentByCard`、保留 pending 待下次重试，且 `noteActivityInvalidate` 先更新 `activityLastPushAt` 再重试（消除持续失败时的 0ms 定时器自旋）。

## 5. 契约与避坑模式沉淀

- **契约 778（`docs/agents/process.md`，与契约 456 同域：文本截断与驻留的内存纪律）**：子代理过程流缓冲与展示文本的「有界滚动窗口 + 剥离父串拷贝」契约。
- **契约 779（`docs/agents/session.md`）**：`progress.tail` 写入语义显式声明与瞬态标记落盘前剥除契约。
- **契约 780（`docs/agents/remote.md`）**：中继出站分级背压与「只丢可覆盖推送」契约。
- **避坑模式 `BP-ENG-042`**（`docs/bug-patterns/`）：在无界累积缓冲上 `slice` 出长期驻留字符串，V8 父串把整份历史钉死在堆里；与 `BP-ENG-036`（`ConsString` 反复平坦化 O(L²)）同族不同根因。

## 6. 验证

- **定向 Vitest（按契约 417 未跑全量）**：17 个测试文件 / **469 例全绿** —— `text` / `messageFold` / `messageOps` / `chatStore.subagent` / `messageStore` / `subagentStream` / `claudeSubagents` / `ClaudeAdapter.subagentTranscript` / `ClaudeAdapter.subagents` / `ClaudeAdapter` / `codexSubagents` / `taskProgressCoalescer` / `relayLeg` / `remoteService.taskProgress` / `relayLeg.dispose` / `relayLeg.reconnect` / `relayPayloadLimit`。
- **真实 V8 堆探针**（`src/main/engine/subagentStream.test.ts` 内以 `--expose-gc` 子进程运行）：`detachDisplayText` 若退化为恒等返回，120 条 200 字切片会留存数百 MB 直接超阈值转红 —— 该用例对「忘了剥离」有判别力。
- **打包 Electron 基准**：60 次 × 1.5 MB 大串切片 + 滑窗折叠 + 强制 GC 后 `heapUsedMb = 23.89`、`largeObjectMb = 12.3`、`progress.tail = 120` 行且唯一行 120、`events = 80`。
- **四配置 `tsc`**：`tsconfig.node.json` / `tsconfig.web.json` / `mobile/tsconfig.json` / `test/tsconfig.json` 全部 exit 0。
- **Lint 与静态门禁**：23 个改动文件 `oxlint` 0 warning / 0 error；`check-reuse`、`engine-lifecycle-bypass-guard`、`arch-budget-guard`、`verify:artifacts`、`contract-verify`、`scope-guard`（23 文件全在声明面内）全部通过。
- **独立对抗审核闭环**：Kimi XAgent 五轮只读审核 —— 首轮独立根因与方案（三条叠加根因）、方案审核（4 项阻断）、实现审核（7 项问题）、零上下文对抗审核（2 项 P1 + 2 项 P2）、逐项收敛后终审 **Pass**。

## 7. 待用户实测

1. **内存稳定性**：桌面端发起含多路并发 Claude / Codex 子代理的长会话（含大段输出、图片、工具调用），连续跑到子代理全部收卡；观察主进程堆不再随子代理输出阶梯式攀升到数 GB，不再闪退。
2. **卡片正确性**：子代理卡过程流无 `progress.tail` 重复行、无 JSON 信封 / Base64 碎片；回卷（CLI 重写 `.output`）后旧行不残留在卡面与最终摘要。
3. **旧版 CLI 回退**（若仍在使用无 `--forward-subagent-text` 的 Claude Code）：后台子代理终态摘要完整（含最后一条无换行记录与 >256 KiB 合法结论）。
4. **中继**（若使用手机端遥控）：高输出终端 / 子代理期间终端不缺字、任务卡进度不卡在旧状态。

## 8. 行为口诀

- **「展示文本一律先剥离父串再驻留 —— 切片存进 tail，就是把整份历史钉进堆」**。
- **「全文只给终态兜底用，进度行只读有界窗口 —— 两条缓冲不许共用一个累加器」**。
- **「快照就是快照：滑窗帧必须显式声明 snapshot，否则折叠层只能当它在追加」**。
- **「背压只许丢可被下一帧覆盖的东西 —— 追加型流丢一帧就是永久缺字」**。

> [← 返回功能索引](../index.md)
