# 一、项目速览

> **2026-12-01 现状**：现行引擎为 **8 家**（`claude` / `codex` / `kimi` / `opencode` / `omp` / `pi` / `dsh` / `antigravity`）；Antigravity 于 2026-11-09 重新接入、2026-12-03 观察期晋级至 `1.5.23`。下文「主 / 副 / 第三 / 第四引擎」分工是 2026-10 的设计快照，不再是当前口径；当前口径见 [`docs/agents/engine.md`](../agents/engine.md)。

- 目标：Windows 桌面 AI Agent 客户端（Electron + React + TS + Tailwind，纯 JS/TS 不碰 Rust）
- 主引擎：kimi-code CLI（官方，经 ACP stdio 驱动，`@agentclientprotocol/sdk`）
- 副引擎：codex CLI（官方，经 app-server v2 ndjson JSON-RPC 驱动）
- 第三引擎：opencode CLI（官方，经 `opencode serve` HTTP + SSE 驱动；单常驻 server 按 `x-opencode-directory` 头路由多目录，模型/凭据完全委托 opencode 自身配置，本程序不做 provider 管理）
- 第四引擎：Oh My Pi（omp）CLI（oh-my-pi，pi 的 batteries-included fork；经 `omp acp` ACP stdio 驱动，每会话一个子进程；模型/凭据完全委托 ~/.omp，支持 kimi/minimax/deepseek 等自定义 provider 与订阅 OAuth）
- 模型：用户自有 kimi token plan（kimi-for-coding）+ minimax token plan（MiniMax-M3），provider 已通用化可任意添加
- codex 的模型出口：直连用户 `~/.codex` 配置/登录（2026-09-14 起内置 ai-server 代理与协议路由已整体移除）
- 视觉主身份：codex 桌面版风格；二维主题 = 明暗模式（浅/深/跟随系统）× 配色主题（Notion 米白默认 / Solarized 暖阳 / Everforest 森林，阅读向色板各含明暗变体）
- 分发形态：Windows 安装包（NSIS `*-setup.exe`）+ 免安装绿色版（`*-portable.zip`）；默认数据 `%APPDATA%\CyberSlots`，支持 `data-path.json` 指针自定义
- Git：`https://github.com/seeyaSisyphus/cyberslots.git`，本地 main 已有全部 commit，**push 需用户确认**

> [← 返回总览](index.md)
