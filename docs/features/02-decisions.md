# 二、总体决策（已定，勿再讨论）

- 自建 Electron 壳（否决 fork ws-b：其引擎聚合在闭源 aioncore）
- codex 永远黑盒：只用官方二进制 + CODEX_HOME 配置 + app-server 协议，内核级需求转移 kimi 侧
- kimi CLI fork（your-kimi）**推迟**：目前全部用官方 CLI，fork 三项（toolModelRouter / 原生 session-fork / swarm 硬触发）留待阶段 5 按需
- 配置单一真源：用户只在设置页配端点+key（safeStorage 加密），ConfigWriter 自动分发到 kimi-home / codex-home / ai-server env（codex 拿不到真实 key）
- `usage_hint_text` 等 config.toml 提示词覆盖由用户自管，程序不碰

> [← 返回总览](index.md)
