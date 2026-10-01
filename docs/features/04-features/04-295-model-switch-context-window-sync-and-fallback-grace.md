# 4.295 切模型即时同步上下文窗口与自动降切宽限（2026-10-01）

## 1. 背景与用户反馈

用户在移动端与桌面端切换模型时反馈两个核心异常：
1. **现象一（大窗口切换未更新）**：会话从 256k 的 Opus 模型切换到 1M 的 Sonnet 模型，输入框 ContextRing 与手机端占用卡显示的上下文窗口数值依然停留在 200k；且在进行多轮对话交互后，窗口依然未更新为 1M。
2. **现象二（小模型切换不生效）**：在手机端尝试将大上下文模型切换为小上下文模型时，点击目标小模型后界面毫无报错，但模型未发生改变，依然停留在原大模型。

经全链路排查，现象一由「Claude 引擎模型不在静态目录导致无法即时更新」叠加「Claude Code 回报的 `modelUsage` 多模型条目末位覆盖存量缺陷」共同引发；现象二由「满窗自动降切机制在手动切换后缺乏宽限期立即顶回」叠加「降切公告仅存在于桌面渲染层内存未落盘投影」共同引发。

---

## 2. 根因深度排查

### 2.1 切模型上下文窗口未即时刷新与手机端缺失同步链路
1. 桌面端此前虽然具备 `syncUsageContextWindow` 逻辑，但其数据源（`contextWindowForModel`）仅基于静态目录（Codex / Kimi / OMP / Opencode / DSH）。Claude Code 的模型（如 Sonnet / Opus / Haiku / Custom）由 CLI 运行时环境变量与动态后端映射决定，并未在静态目录注册，导致匹配恒定失败（`undefined`）；
2. 移动端此前完全缺失模型切换的即时窗口同步：主进程在处理 `session.setModel` RPC 时未更新 `runtime.usage` 的 `size`，手机端的 ContextRing 数据只能死等下一个回合引擎自发回推 `usage.update` 事件。

### 2.2 Claude Code `result.modelUsage` 多模型条目末位覆盖（存量缺陷）
1. Claude Code CLI 在回合结束（`result` 事件）中上报的 `modelUsage` 对象，不仅包含当前主模型的用量与窗口，还会同时携带会话生命周期内调用过的子代理（Subagent）或次级模型的条目（例如主模型 `deepseek-flash[1M]: { contextWindow: 1000000 }`，次级/子代理 `union-alpha[262k]: { contextWindow: 200000 }`）；
2. 适配器原循环为：
   ```ts
   for (const mu of Object.values(modelUsage)) {
     const cw = num(mu?.contextWindow);
     if (cw && cw > 0) this.lastContextSize = cw;
   }
   ```
3. 该实现无条件采用「最后一个遍历到的条目覆盖前项」策略。子代理条目通常追加在对象后方，导致即使引擎在每一轮都诚实汇报了主模型的 1000k 窗口，其读数依然在每一轮末尾被子代理的 200k 覆盖，造成占用卡永远钉死在 200k 的假象。

### 2.3 满窗自动降切无宽限期将手动切换顶回且手机端无声
1. 桌面端渲染层设计了满窗自动降切策略（`tryContextFallback`）：当上下文占用达阈值（默认 90%）且命中降切规则表（`settings.contextFallbackRules`，默认内置 `k3 256k → k3` 等）时，会自动热切回大模型以保障长任务续跑；
2. 用户在手机端手动切到小模型后，下一个 usage 更新或回合立即触发自动降切，将模型强制切回大模型；
3. 原自动降切系统公告（`announceSystem`）仅在桌面渲染层内存插入，未经过主进程权威落盘，移动端无感知，表现为「切换不生效，还是大模型」。

---

## 3. 架构与改动落地

### 3.1 主进程全引擎上下文窗口解析与桥接帧（`src/main/engine/modelContextWindow.ts`、`src/main/engine/SessionManager.ts`）
1. 新增主进程窗口解析器 `resolveModelContextWindow(engine, modelId, deps)`：
   - 全面覆盖 Codex（静态目录）、Kimi（配置 models）、OMP（本地目录）、Opencode（ServerHost 目录）、DSH（CatalogService）以及 Claude（习得表）；
2. 主进程 `SessionManager` 在 `models.update` 且模型发生真实变化时（排除同模型回声），提取当前会话最近一次 `lastUsageSnapshot`，即时合成一帧带 `origin: 'model-switch'` 的 `usage.update` 广播至桌面与移动端；
3. `origin: 'model-switch'` 作为桥接帧，仅用于在切换瞬间平滑更新 UI 圆环占比与窗口大小，引擎下个回合的实测值到达后自然覆盖。

### 3.2 Claude 习得窗口表与主模型优先择取（`src/main/engine/claude/modelWindows.ts`、`src/main/engine/claude/ClaudeAdapter.ts`、`src/main/engine/claude/resolveClaude.ts`）
1. **习得窗口表持久化**：新增单例 `ClaudeModelWindows`，将会话收到的各实际模型 `contextWindow` 持久化至 `userData/claude-model-windows.json`，支持变体后缀（`[1M]` / `[262k]`）双向容错查找；
2. **主模型优先择取**：在 `ClaudeAdapter.handleResult` 解析 `modelUsage` 时，以当前主模型基础 ID（剥离变体后缀）为准优先匹配对应的条目；未命中时才回退兼容末位值；同时支持 `resolvedModel`（后端实报模型全名）兜底 default 槽位。

### 3.3 满窗降切与超窗警告跨端权威落盘（`src/main/engine/SessionManager.ts`、`src/main/ipc.ts`、`src/main/remote/remoteService.ts`、`src/shared/contextWindowNotice.ts`）
1. 桌面渲染层的降切公告改走主进程 `appendSystemText`（落盘至消息库并触发 `session.noteAppended`）；
2. 主进程 `remoteService` 在捕获 `session.noteAppended` 时向移动端派发 `session.invalidate`，触发移动端即时重拉最新系统消息；
3. 手动切小窗模型的「⚠ 已超过新模型窗口」超窗警告逻辑抽取为纯函数 `contextOverflowNotice`（`src/shared/contextWindowNotice.ts`），由主进程统一落盘并分发，双端可见。

### 3.4 手动切换优先与降切宽限期（`src/renderer/src/store/chatStore.ts`）
1. 引入手动切换宽限台账 `manualModelPicks`（时长 15 分钟）：
   - 桌面选择器成功路径显式登记；
   - 手机端 RPC 切换经由 `models.update` 差分识别并登记；
   - 降切自身引发的模型变更因已提前乐观更新 `ui.models.current`，回声不会误登记宽限；
2. 满窗降切在目标模型处于宽限期内时直接放弃降切，严格尊重用户手动选择；
3. `usage.update` 带有 `origin === 'model-switch'` 时跳过降切触发判断，杜绝切换桥接帧自身触发降切。

---

## 4. 研发规范沉淀

在根目录 `AGENTS.md` 沉淀第 285 条契约：
* **切模型上下文窗口即时同步与满窗自动降切宽限契约（强制）**：
  会话切换模型（桌面选择器或手机 RPC `session.setModel`）时，主进程必须基于目录与习得表即时派发带 `origin: 'model-switch'` 的 `usage.update` 桥接帧刷新双端上下文窗口（ContextRing 与手机端占用卡），严禁让窗口停留在旧模型值等待下个回合；Claude Code 的 `result.modelUsage` 多模型条目在提取上下文窗口时，必须严格按主模型基础 ID（剥离变体后缀后）优先匹配，严禁遍历末位覆盖导致子代理小窗口篡改主模型；手动切换模型后必须在渲染层维护 15 分钟宽限期（`manualModelPicks`），宽限期内满窗降切（`tryContextFallback`）严禁将用户手动选择的模型顶回，且 `model-switch` 桥接帧绝不触发自动降切；降切与超窗提示必须通过主进程 `appendSystemNote` 权威落盘并广播（`session.noteAppended` → `session.invalidate`），彻底消除跨端通知盲区。

---

## 5. 验证结果

1. **类型检查与静态守卫**：
   - `npm run typecheck`（Node + Web + hooks-guard 525 文件 + check-reuse 927 文件）：全部通过，0 错误；
   - 移动端 `npx tsc --noEmit -p mobile/tsconfig.json`：全部通过，0 错误。
2. **单元测试与回归**：
   - `src/shared/contextWindowNotice.test.ts`：纯函数警告测试 100% 通过；
   - `src/main/engine/claude/modelWindows.test.ts`：持久化、重载、脏数据过滤、变体后缀查找测试 100% 通过；
   - `src/renderer/src/store/chatStore.modelSwitch.test.ts`：宽限期拦截、过期恢复、origin 免降切、降切回声不误记 100% 通过；
   - `src/renderer/src/store/chatStore.contextWindow.test.ts`：桌面端窗口同步职责调整测试 100% 通过；
   - `src/main/engine/claude/ClaudeAdapter.test.ts`：多模型主模型优先、变体容错、resolvedModel 兜底等 94 项测试 100% 通过；
   - 全模块套件（18 套件 / 218 测试）100% 绿灯通过。

> [← 返回总览](../index.md)
