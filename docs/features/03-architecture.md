# 三、架构（as-built）

```
Renderer (React+Tailwind+zustand, i18n zh/en, 二维主题)
   ←IPC(typed, shared/ipc.ts)→ Main (Node)
        ├ SessionManager ── 会话生命周期/持久化/未读/通知/fork/steer/compact
        │    ├ KimiAdapter   → spawn `kimi acp`（ACP stdio，降级兜底通道）
        │    ├ KimiKapAdapter → 共享单例 `kimi web`（KAP：REST /api/v1 + WebSocket，首选通道，§4.26）
        │    ├ CodexAdapter  → spawn `codex app-server`（ndjson JSON-RPC v2）
        │    ├ OpencodeAdapter → 共享单例 `opencode serve`（HTTP REST + SSE 事件流）
        │    └ OmpAdapter    → spawn `omp acp`（ACP stdio，同 kimi 基建；approval/思考档走 spawn flag）
        ├ KapServerHost ── 懒启动单例 `kimi web`（发现优先于 spawn：复用已跑实例 + server.token bearer；§4.26）
        ├ OpencodeServerHost ── 懒启动单例 serve（自选空闲端口 + 随机 Basic 密码）
        ├ OpencodeEventHub ── 每 directory 一条 SSE，按 sessionID 分发到 adapter
        ├ TerminalService ── 每会话一个真 PTY（@lydell/node-pty ConPTY），面板内嵌终端后端
        ├ AiServerHost ── utilityProcess.fork(codex-server.js)，127.0.0.1 动态端口
        ├ ConfigWriter ── userData/kimi-home/config.toml + userData/codex-home/config.toml
        ├ CronService ── 定时任务（零依赖 cron 匹配器 + 无头/绑定会话）
        └ windowTheme ── 无边框标题栏随主题换色（titleBarOverlay）

  kimi acp  → 各 provider 官方端点直连（config.toml type=openai / openai_responses）
  codex     → 内置代理 →（模型名含协议路由：chat 槽走 responses↔chat 转换，responses 槽直通）
```

- 数据目录：dev 为 `%APPDATA%/cyberslots`，打包版为 exe 同级 `./data`
- 统一消息模型：`shared/types.ts` 的 `UnifiedMessage` / `EngineEvent`，引擎细节不越过 adapter 层

> [← 返回总览](index.md)
