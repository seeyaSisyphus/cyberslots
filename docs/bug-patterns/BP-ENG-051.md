# BP-ENG-051：终端增量投影按静态字符串处理，导致丢字、吞输出与跨代串数据

- **症状**：终端增量读取出现 ANSI 后续文本被吞、CRLF 多换行、emoji 跨条目分页静默丢失、旧 PTY 迟到数据进入新 incarnation、重建失败丢失旧历史，或删除会话后远程终端仍输出。
- **根因**：把 PTY 输出当作可随意切片/截断的静态字符串与静态 id，缺少跨分片状态机、绑定代次的游标和当前进程/owner 守卫；原始 replay 是滑窗 ANSI 流，不能直接做增量 diff；旧进程回调与 spawn 失败路径也未原子收口。
- **修复模式**：
  - 原始 replay 仅服务 xterm / 远程重放；Agent 消费独立 append-only ANSI 日志投影，状态机跨分片处理 CSI / OSC / DCS 与 C0，退格/擦除/TUI 明确降级。
  - 游标绑定 `incarnation` 与投影条目位置，环裁剪推进 `oldestCursor` 且不劈代理对；`overflow`、`maxChars` 截断与 `rebuilt` 分开表达。
  - 所有事件、退出记录与清理按当前 proc / owner / 会话身份守卫；重建先 spawn 成功再替换旧 live，删除会话同时回收桌面与精确 `remote:<sessionId>` PTY。
- **错误示例**：`replay.slice(...)` 直接作为增量；只按 terminal id 维护单份状态而不校验 incarnation；旧 proc 的 `onExit` 无条件广播 banner；cwd 变化先 `dispose` 再 spawn；删除会话只清有 owner 的桌面 key。
- **正确实现**：`src/main/terminal/terminalText.ts`、`TerminalReadService.ts`、`TerminalService.ts`、`terminalSessionLifecycle.ts`、`src/main/remote/remoteTerminalLifecycle.ts`。
- **同类现场与计次**：首轮实现审核发现原始 replay diff / 旧 proc 串代；后续独立审核又发现 OSC 状态吞输出、CRLF 与控制序列交互、emoji 跨条目丢字与重建失败销毁旧 live，均为终端流式状态与生命周期按静态数据处理的同类模式，计为 2 次。
- **回归锚点/守卫**：`terminalText.test.ts`、`TerminalReadService.test.ts`、`TerminalService.test.ts`、`terminalMcp.integration.test.ts`、`terminalMcp.gateway.integration.test.ts`、`TerminalService.pty.integration.test.ts`、`remoteTerminalLifecycle.test.ts`、`remoteService.terminal.test.ts`；契约 865；代码提交 `7be88815`。定向 266 通过 / 1 默认跳过，真实 PTY 单独通过，接缝包 634 通过。
- **相关**：BP-ENG-042 / BP-ENG-043 记录展示文本父串驻留与加载期整理幂等，同属「终端/流式文本生命周期处理不当」但根因不同。
