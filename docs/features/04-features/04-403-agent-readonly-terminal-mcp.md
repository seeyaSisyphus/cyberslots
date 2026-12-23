# 4.403 Agent 只读终端 MCP（安全增量读取与生命周期收口）

> 2026-12-22 落地：用户要求让 Agent 能像读取内置浏览器数据一样读取内嵌终端，同时明确「Agent 本来可以直接执行脚本，不要增加阻碍」。因此本期只提供现有终端的只读观察能力，普通命令、脚本、构建、测试与可靠退出码继续走引擎自身的内建 shell/命令工具。
>
> 关联：[契约 865](../../agents/browser-computer.md)、[避坑模式 BP-ENG-051](../../bug-patterns/BP-ENG-051.md)、代码提交 `7be88815`。

## 一、范围与工具契约

- 新增 `cyberslots-terminal` 内置 MCP，仅暴露两个工具：
  - `terminal_list`：列出当前 root 会话用户已打开的桌面终端，包含 running / exited 状态、`initialCwd`、`incarnation`、`shellExitCode`、`lastOutputAt`。
  - `terminal_read`：读取当前快照，支持 `tailLines`（默认 80、最大 500）或 `after`（上次返回的 `nextCursor`，与 `tailLines` 互斥），以及 `maxChars`（默认 16384、最大 65536）。
- 唯一终端可省略 `terminalId`；零终端返回 `NO_TERMINAL` 并停止重试；多终端返回 `AMBIGUOUS_TERMINAL` 与 `candidates`，按 `initialCwd` / 状态 / `lastOutputAt` 区分，无法区分时询问用户，禁止猜测。
- 读取是即时快照，无写入、创建、输入、resize、dispose、wait 或 streaming；不新增设置项、审批流、连接向导或终端专属 UI。普通命令继续由引擎内建 shell 完成，`shellExitCode` 只表示 shell 进程退出码。
- 工具描述自足说明只读、路由、分页与不可信数据边界；OpenCode / DSH 共享网关另由 `renderMcpServerInstructions('terminal')` 注入简短双语说明，不增加 `hintFlag` 或系统提示词。

## 二、增量读取与状态语义

- `src/main/terminal/terminalText.ts`：跨分片 ANSI/VT 状态机，剥离 CSI / OSC / DCS / APC / PM / SOS 控制序列；CRLF 与 bare CR 归一，escape / CSI 内 C0 按 VT 执行；退格、擦除、光标移动与备用屏按 append-only 降级并标记 `degraded`。
- 有界条目环以 `entrySeq` + `projectedCharOffset` 表示位置，对外编码为绑定 `incarnation` 的不透明游标；裁剪条目前缀同步推进 `oldestCursor`，分页与裁剪不劈开 UTF-16 代理对。
- `truncated` 仅表示本次 `maxChars` 还有未返回文本，`after=nextCursor` 可继续向最新输出读取；`overflow` 表示传入游标早于保留历史并从 `oldestCursor` 接续；`historyAvailable=false` 表示更早历史已被裁剪；`rebuilt=true` 表示进入新 incarnation、旧游标失效，并从新流最早可用位置分页；每次成功读取都返回 `oldestCursor` 以访问最早保留文本。
- `src/main/terminal/TerminalReadService.ts` 是唯一参数解析与读取出口；Provider 直接透传原始参数。每终端与全局均有投影预算，超出时淘汰最久未用状态的历史但保留状态，使旧游标显式 overflow、后续输出仍可读。

## 三、权限、生命周期与安全边界

- 每次 list / read 都重新校验：会话存在、root 角色、未归档、引擎支持 MCP、`sessionPolicyFor.allowBuiltinMcp`，再由 `TerminalService` 执行 exact owner 校验；XAgent、raceRole、sidechat、engine-child 不开放。
- Antigravity 首期因 20k 清单预算显式排除，Kimi 沿用 `mcpToolSupport: 'unsupported'`；Claude / Codex / OMP / OpenCode / DSH / Pi 按各自既有 MCP 通道接入。
- `src/main/terminal/TerminalService.ts` 为真实 spawn 生成单调 `incarnation`，旧 PTY 迟到的 data / exit 在 replay、IPC、remoteTap 与 Agent 投影全部入口丢弃；cwd 变化或 owner 冲突时先 spawn 成功再替换旧 live，失败时旧 PTY、replay 与投影保持不变。
- 自然退出保留 owner、incarnation、退出码与最终投影；同 cwd 重建只携带仍在预算内的历史后缀，跨 owner 同 id 不继承历史或 replay。
- `session.deleted` 经 `src/main/terminal/terminalSessionLifecycle.ts` 同时调用 `disposeByOwner` 与 `RemoteService.handleSessionDeleted`，精确回收桌面终端、`remote:<sessionId>` PTY、远程附着与攒批缓冲；`session.closed` 不清理 PTY。
- `src/main/infra/mcpLoopback.ts` 移除 fallback token 旁路，空 sessionId 与未绑定 Bearer 一律 fail-closed，`/call` 只使用 token 绑定的会话身份。
- 终端正文与 metadata 均标记为 untrusted；工具日志只记录会话、工具名、字符数、耗时与结果码，不记录正文或初始目录。

## 四、关键文件

- `src/main/terminal/terminalMcpProtocol.ts`：工具 schema、描述、参数校验与错误码。
- `src/main/terminal/terminalText.ts`：ANSI 状态机、有界文本环与不透明游标。
- `src/main/terminal/TerminalReadService.ts`：投影订阅、list / read、预算与恢复语义。
- `src/main/terminal/TerminalMcpProvider.ts`：资格判定、MCP 通道、错误恢复与输出信封。
- `src/main/terminal/TerminalService.ts`：PTY 生命周期、exited 元数据、owner 隔离与观察事件。
- `src/main/terminal/terminalAgentTypes.ts`：Agent 观察面领域类型与远程前缀单一真源。
- `src/main/terminal/terminalSessionLifecycle.ts`、`src/main/remote/remoteTerminalLifecycle.ts`：会话删除与远程终端状态收口。
- `src/main/index.ts`：ReadService / Provider 注册、生命周期接线与 shutdown 清理。

## 五、验证与边界

- 定向 Vitest：**266 通过 / 1 默认跳过**（默认跳过项为显式门控的真实 PTY 用例）；`CS_TERMINAL_PTY_PROBE=1` 单独运行真实 Linux PTY 用例通过，覆盖真实 spawn、resize、彩色输出、退出码 7 与清理。
- 接缝包 **634 条用例通过**；五路独立子代理复审全部 `approve`。Node / Mobile / 测试套 `tsc` 与架构预算通过，改动文件定向 lint 0 诊断；完整 `typecheck`、lint 与 `scope:check` 仍被其他并发会话文件阻断。
- 清单预算保持原阈值：raw ≤45000、Antigravity 实际注入清单 expanded ≤65000；Antigravity 经真实 `collectBuiltinMcp` 路径确认不注入 terminal。
- **待用户实测**：在 Claude / Codex / OMP / OpenCode / DSH / Pi 会话中打开右侧终端并产生失败日志，让 Agent 读取终端输出；确认无额外审批与焦点抢占，多终端时给出候选或询问用户，且普通命令仍走引擎内建 shell。
