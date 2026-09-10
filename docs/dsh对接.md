# DSH 对接评估与决策

> 状态：**历史调研结论（已被实现取代）**。本文记录截至 2026-08-15 的源码调研（当时 `0.1.0-rc.5`）；cyberslots 后续已把 DSH 接为第七引擎（见 `docs/features/04-features/04-47-dsh-engine.md`），本文的协议与 preset 事实按当时版本记录，**以 04-47 与 `src/main/engine/dsh/protocol.ts` 为准**。

---

## 1. 结论

1. 当前 DSH 仍是 developer preview，当前源码版本为 `0.1.0-rc.5`。
2. 现在只独立使用 DSH；cyberslots 不把 DSH 作为正式引擎、不接 WSL、不接赛马。
3. 等以下稳定信号出现后，再启动正式接入：
   - `host.describe` 返回 `protocolVersion`，或官方提供稳定的外部 client SDK；
   - 会话日志格式离开 version `0`，或提供跨版本迁移；
   - DSH 脱离 rc 或官方声明 API stable。
4. 如果确实需要提前验证，只做“实验预览适配器”，默认关闭，不承诺会话/协议兼容。

---

## 2. DSH 当前技术事实

### 2.1 协议

DSH 不是 OpenAI-compatible 引擎。

- 上行：`POST /api/<method>`，请求体为 `client-request` 信封。
- 下行：两条只下行的 WebSocket：
  - `/api/events.mux`：会话事件流；
  - `/api/events.host`：host 级事件流。
- 每帧为 JSON 文本 `server-request`，payload 为 `MuxFrame` / `HostFrame`。
- 权限/提问回答走 `POST /api/respond`。
- `/api/events.mux` 普通 GET 返回 426，无 SSE 回退。
- 流式文本来自 `assistant/chunk` 事件中的 `StreamChunk`：
  `block-start / text-delta / reasoning-delta / tool-call-delta / block-end / usage / finish`。

关键源码：

- `packages/host/apiproxy/src/api/rpc.ts`
- `packages/host/apiproxy/src/api/events.ts`
- `packages/client/connection/README.zh.md`

### 2.2 信任边界

- `dsh web` 默认绑定 `127.0.0.1:3080`。
- `/api` 只接受 loopback（`localhost`、`127/8`）或显式 `trustedHosts`。
- 当前**没有认证层**；不允许 `--host 0.0.0.0`。
- cyberslots 主进程用 `http://localhost:3080` 和 `ws://localhost:3080/api/events.mux` 可通过该信任栅栏。

### 2.3 运行形态

- 一个 `dsh web` 进程承载多个 DSH session，类似 kimi KAP / opencode serve。
- 推荐未来使用 `DshServerHost`：
  - 发现外部实例；
  - 否则托管 spawn `dsh web`；
  - `host.describe` 做就绪探测；
  - 进程代际、退出清理、懒重启。
- 未来 runtime 配置建议：
  ```ts
  dshRuntime:
    | { kind: 'windows' }                 // DSH 跑在 Windows
    | { kind: 'wsl'; distro: string }     // cyberslots 托管 WSL 中的 DSH
    | { kind: 'external'; url: string }   // 用户自己启动
  ```

---

## 3. DSH 模式 / preset

### 3.1 核心概念

- DSH 的“模式”是 **agent preset**，本质是插件组装。
- preset 在 `session.create` 时通过 `agentPreset` 指定，会话开始后不可切换
  （`agentPreset.select` 对非 blank 会话返回 `agent-preset-locked`）。
- cyberslots 将来应把 preset 作为**创建会话前的参数**，对话中只显示、不切换。

### 3.2 内置 preset 与能力

| preset | 能力 |
|---|---|
| `standard` | bash/fs/search、jobs、skills、goal、plan、compaction、subagents/workflow、ask_user、todo、web |
| `code` PTC | 标准模式 + Code Mode SDK 工具呈现 |
| `cordis` 创造 | 标准模式 + runtime 检查/预设创作；**本次明确不对接** |
| `minimal` 极简 | 仅一个持久 shell（win32 = pwsh，POSIX = bash；0.1.3 起已无 str_replace_editor 与 fs-local）；无 plan/goal/compaction/skills/subagent/workflow/ask_user/todo/web |

### 3.3 动态工作流归属

- 动态工作流是 `workflow` + `ralph` 工具，不是独立模式。
- 仅 `standard / code / cordis` 有；`minimal` 没有。
- cyberslots v2 可将 `tool-workflow/*` 事件映射到 Workflow 卡；v1 先用通用工具卡。

### 3.4 极简模式的关键风险

- （当时）官方 minimal 的 `str_replace_editor` 挂在 `dsh-fs-local` 上；0.1.3-alpha.1 起该工具与 fs-local 已从 minimal/sdk-minimal 移除，极简只剩受宿主 sandbox 约束的持久 shell。
- `fs-local` 不是沙箱，`config.cwd` 只是解析基准；绝对路径和 `..` 可逃逸。
- 因此在当时版本 `/permission read-only` 能约束 minimal 的 `bash`，**不能约束 minimal 的 `str_replace_editor`**（当前版本该缺口已随工具移除消失）。
- 普通对话使用 minimal 时（当时）cyberslots 的权限档语义会失真；当前 minimal 只剩受沙箱约束的持久 shell，权限档语义成立。

---

## 4. WSL 与路径映射

### 4.1 网络可达性

- WSL2 默认 localhost forwarding 下，Windows 可访问 WSL 内 DSH 的
  `http://localhost:3080`。
- DSH Host 栅栏将 `localhost` 视为 loopback，因此 Electron 主进程 fetch/WS 可接入。

### 4.2 工作目录

- WSL 中的 DSH 只认 Linux 路径：
  - `/home/...`（WSL ext4）
  - `/mnt/c/...`、`/mnt/d/...`（Windows 盘符映射）
- DSH web 的目录选择器返回的也是 Linux 绝对路径。

### 4.3 混合引擎路径原则

- cyberslots 内部继续使用统一路径（推荐 Windows 规范路径）。
- 只在 DshAdapter / DshServerHost 边界翻译：
  ```ts
  D:\demo\proj  ->  /mnt/d/demo/proj
  /mnt/d/demo/proj/src/a.ts  ->  D:\demo\proj\src\a.ts
  ```
- Windows 盘符项目可以支持 WSL DSH 与 Windows 引擎混合赛马。
- WSL ext4 项目（`\\wsl.localhost\...`）v1 不做混合赛马，仅考虑全 WSL DSH。

### 4.4 路径映射待办

- 使用 `wslpath` 或等价语义，不做手写字符串替换。
- 处理空格、中文、大小写、UNC、符号链接。
- 附件、选区、工具结果路径都要走同一映射。

---

## 5. 赛马角色策略

赛马铁律：**只有 Builder 写盘。**

### 5.1 角色允许矩阵

| 角色 | 官方 minimal | standard / code | 说明 |
|---|---|---|---|
| Builder | 可用，推荐尝试 | 可用 | Builder 合法写盘；minimal 工具够实施/测试 |
| Racer | **不可用** | 可用 | minimal 编辑工具不受只读沙箱约束 |
| Judge | **不可用** | 可用 | 同上 |
| Auditor | **不可用** | 可用 | 同上 |
| PreJudge | **不可用** | 可用 | 同上 |

### 5.2 DSH 只读角色的正确姿势

- preset 用 `standard` 或 `code`。
- 会话创建后先执行 `/permission read-only`。
- 叠加 `READONLY_GUARD`。
- 因为 DSH `sandboxPolicy.resolve()` 以 session cwd 为 workspace root，
  盘符映射后的 `/mnt/d/...` 只读边界也正确。

### 5.3 如果需要 minimal-like 只读角色

制作自定义 user preset `minimal-readonly`，不需要改 DSH 源码：

1. 复制官方 minimal preset：
   ```sh
   dsh_home="${DSH_HOME:-$HOME/.dsh}"
   mkdir -p "$dsh_home/.agent-presets"
   cp -R <dsh源码>/apps/cli/config/agent-presets/minimal \
         "$dsh_home/.agent-presets/minimal-readonly"
   ```
2. 修改 `preset.yml` 的 `name` / `description`。
3. 修改 `agent.cordis.yml`，只改一行：
   ```yaml
   - id: fs-local
     name: '@deepseek-ai/dsh-fs-local'
   ```
   改为：
   ```yaml
   - id: fs-sandbox
     name: '@deepseek-ai/dsh-fs-sandbox'
   ```
4. 重启 `dsh web`。

效果：

- `bash` 被 sandbox policy 约束；
- `str_replace_editor` 在 read-only 下返回 `FS_SANDBOX_DENIED`；
- 保留 minimal 的工具 schema 和 persona。

注意：该 preset 是 user preset，需随 DSH 版本复查。

---

## 6. 社区 preset 评估

### 6.1 `dsh-anchored-standard`

- 社区实验项目，pin DSH `0.1.0-rc.5`。
- 思路：首请求用 minimal persona + `bash + str_replace_editor` 工具 schema，
  首次 `tool/call` / `assistant/message` 后晋升到受控工具目录。
- Windows 上以自定义 Git Bash 代替 PTY bash：
  - 非持久；
  - 直接 `ctx.subprocess.spawn`，**绕过 DSH sandbox**；
  - 不是官方 minimal 的逐字节等价 schema。
- 结论：可独立体验，**不作为 cyberslots 正式路径依赖**；
  未来若用户安装，只作为普通 user preset 展示，不做能力特判。

### 6.2 通用原则

- 社区插件层出不穷时，cyberslots 不追插件，只认：
  - `agentPreset.list` 列出的 preset；
  - 会话日志里的 `tool/call` / `tool/result`；
  - `request/header.tools` 推导的实际能力。
- 未知事件/工具统一进 compatAudit，不 crash。

---

## 7. 未来正式接入设计要点

### 7.1 模块

- `DshServerHost`：进程托管 / 外部发现 / 就绪 / generation。
- `DshAdapter`：实现 `EngineAdapter`，只发射 `EngineEvent`。
- `DshPathMapper`：隔离 WSL / Windows 路径转换。
- preset 选择器：建会话前选择 `standard / code / minimal` 或 user preset。

### 7.2 能力映射

| cyberslots 能力 | DSH 实现 |
|---|---|
| 文本 / 思考 | `assistant/chunk` |
| 工具卡 | `tool/call` + `tool/result` |
| Plan | `/plan`，并叠加 `/permission read-only` |
| Goal | `goal.create/edit/pause/resume/complete/clear` |
| 权限 | `approval/requested` / `question/requested` + `/api/respond` |
| 模型 / effort | `session.models` / `session.selectModel` |
| compact | `/compact` |
| fork / sidechat | `session.fork` |
| steer / queue | `session.prompt` 的 `mode: steer / queue` |
| usage | `assistant/chunk` 的 `usage`、`assistant/message.usage` |
| swarm | 无原生；`SessionCapabilities.swarm = false` |
| MCP 注入 | v1 不支持 |

### 7.3 模型身份

- DSH 模型是 `{ provider, model, reasoningEffort }`。
- cyberslots 单 `modelId` 字符串不足，需增加 provider 维度或使用稳定编码。

### 7.4 会话身份与持久化

- `session.create` 支持预分配 `sessionId`。
- 建议 cyberslots 会话 id 与 DSH session id 对齐。
- DSH web API 当前没有 session delete/close；cyberslots 删除不会删除 DSH 侧历史。
- 在会话格式稳定前，不承诺 DSH 会话跨版本恢复。

---

## 8. 如果提前做实验预览，范围限定

只允许：

- 引擎标记为 `dsh-preview`，默认关闭；
- 支持外部已启动的 DSH；
- 支持 `standard / minimal`；
- 只做基础对话流：
  `session.create / prompt / cancel / events.mux / respond / usage / turn.ended`；
- 不做 WSL 专用 picker、赛马、Goal/Plan/Compact、引擎切换。

不允许：

- 改 `SessionManager` 的 cwd 模型；
- Race 增加 DSH 角色；
- 自动安装 / 管理社区 preset；
- UI 承诺会话可跨 DSH 版本恢复。

---

## 9. 发布节奏判断

- DSH 仓库无 roadmap / release date。
- 当前版本 `0.1.0-rc.5`；会话格式 version `0`；`host.describe` 无 `protocolVersion`。
- 项目约两个月，仍处于极高速重构期。
- 非正式推测：适合正式对接的稳定信号可能在 1–3 个月左右出现；
  真正 1.0 可能更久。
- **不要按日期等待**，按以下信号判断：
  1. `protocolVersion`；
  2. session format 稳定或可迁移；
  3. 脱离 rc / 官方 API stable。

---

## 10. 当前行动清单

- [x] DSH 协议 / preset / WSL / 赛马 / 插件评估完成。
- [x] 决策：暂不作为正式引擎接入。
- [x] 决策：cordis preset 不对接。
- [x] 决策：正式接入前独立使用 DSH。
- [ ] 后续跟踪 DSH `host.describe` 与版本发布。
- [ ] 稳定信号出现后，按本文第 7 节启动设计。
