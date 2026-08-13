# 九、后续路线（未做，按优先级）

## P1 待做
- （✅ 已完成）diff 查看器 + 文件变更逐个/全部 接受·回退（已接受文件保留展示为已接受态）— 见 §4.7
- @ 文件补全（commands.update 事件已透传，UI 未做）
- （✅ 已完成）slash 命令菜单（目录扫描 skills/commands + 引擎推送内置命令三组合并 + 发送侧跨引擎路由）— 见 §4.4
- （✅ 已完成）会话搜索（简单全文：跨会话检索标题 + 消息正文，Ctrl+F 跳转高亮 — 见 §4.35）；导出 Markdown、会话重命名/置顶 UI（置顶字段已有）
- MCP 统一管理页（双引擎 config 同步）
- CLI 路径设置项（cliEntry 参数 adapter 已支持，设置页未暴露）
- 托盘、开机自启、全局快捷键、窗口记位、electron-updater

## P2 待做
- swarm 进度面板增强（模型/token/耗时列；依赖引擎事件面，可能需 fork）
- 成本仪表盘（usage 事件已有 costUsd 字段）
- 执行过程时间线
- （✅ 已完成）回退提问 — 见 §4.19（逐提问影子快照 + 消息截断 + contextSeed 重播，未用 codex fork/rollback 与 kimi 重放的旧设想）

## 阶段 5：your-kimi fork（按需启动，用户确认后才做）
- toolModelRouter：按工具类型路由 subagent 模型（读类→小模型，写类→主模型）+ 规则表 UI + 决策日志
- acp-adapter 补 session/fork 原生实现（替换现在的历史重放降级）
- swarm.run 硬触发接口
- fork 改动集中三个独立模块，rebase 冲突面小

> [← 返回总览](index.md)
