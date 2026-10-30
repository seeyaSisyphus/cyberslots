# 4.112 手机端远程流式输出平滑度升级 · 正文 Drip 打字机与收尾无缝交接 · Thinking 默认折叠 · 跨端队列 Ack 真实回环确认

## 1. 概述与背景

本模块聚焦移动端（PWA `mobile/`）与桌面端在远程会话执行过程中的**流式渲染平滑度**、**回合收尾无缝交接**、**思考过程（Thinking）交互降噪**以及**跨端排队操作 Ack 真实性与时序一致性**的系统性升级与缺陷收口：

1. **正文流式输出分段突顿（用户体验优化）**：此前桌面端 `remoteService` 采用 600ms 批处理窗口（`STREAM_FLUSH_MS`）推送 `session.stream` 增量，移动端收到后直接整段上屏，导致长文本生成时呈现「每秒蹦出大段文本、停顿、再蹦出大段」的跳动卡顿感，缺失现代 AI 客户端的打字机流式观感。
2. **思考过程（Thinking）流式大段跳动与突发折叠（功能设计遗漏收口）**：桌面端为避免 `session.stream` 污染，未向移动端下发 `thinking.delta` 细粒度流，而是通过 2.5s 节流的 `session.invalidate` 通知手机端增量拉取；而独立 `ThinkingBlock` 此前在流式中无条件自动展开，导致手机端呈现「大段思考文本突现 → 停顿 → 又突现一大段 → 结束后突然折叠」的剧烈跳动，且与组内紧凑行 `ThinkRow`（默认点击展开）交互模式不一致。
3. **回合结尾正文消失回跳闪烁（功能设计遗漏收口）**：在回答输出接近尾声时，手机端收到 `session.turnEnded` 或 `session.updated`（idle/closed）会**瞬间删除本地 `streamBySession` 实时流式气泡**；而落盘正文的拉取依赖随后的三段式 `refetch`（300ms/1200ms/4000ms），在响应落地前的数百毫秒网络空窗期内，消息列表中的正文瞬间蒸发并回跳至工具调用列表，待 refetch 到达后又重新显示完整结尾，产生严重的视觉闪烁与断层感。
4. **跨端排队四操作「假成功」与丢单风险（时序与一致性收口）**：此前 `session.enqueue`、`removeQueued`、`moveQueued`、`steerQueued` 四个 RPC 在主进程接收后即刻返回 `ok`，但实际仅是将事件转发进桌面渲染层的 16ms 合批队列；若遭遇渲染窗口重载（Reload）、崩溃或后台合批丢弃，手机端已显示「已入队·桌面同步可见」却再也无法被真正执行；此外 `markPlanImplemented` 仅写磁盘未通知渲染层导致被二次防抖落盘覆盖，远程 undo 成功后缺少跨端广播等。

---

## 2. 详细设计与实现

### ① 客户端滴漏缓冲区与打字机平滑（`useDripText` + `remoteService.ts`）

- **双端协同平滑策略**：
  - **主进程攒批提速**：`src/main/remote/remoteService.ts` 将 `STREAM_FLUSH_MS` 攒批窗口从 600ms 缩短至 300ms，在不增加过多 relay 流量的前提下将数据到达密度提升一倍；
  - **移动端 Drip 自适应释放（`mobile/src/hooks/useDripText.ts`）**：引入专用滴漏 hook，将到达的整段累计正文作为目标值，按 40ms 节拍（`TICK_MS`）匀速释放字符；
  - **自适应排空算法**：每拍释放量基于积压量自适应提速（`Math.ceil(backlog / (DRAIN_MS / TICK_MS))`，默认排空基准 `DRAIN_MS = 320ms`），持续流式输入时维持稳定约 320ms 的微小感知滞后，单次大段到达时呈几何级数快速追平；
  - **非前缀延续与 Unicode 保护**：当输入文本发生非前缀替换（换回合、清空、落盘替换）时立即全量同步，严禁历史段拼接到新段；严格避开 UTF-16 代理对（Surrogate Pairs），防止 emoji 字符被拆半产生乱码；
  - **管道集成（`SessionPage.tsx` / `SideChatOverlay.tsx`）**：流式气泡文本经 `useDripText` 过滤后再传入 `mergeStreamEcho` 进行前缀对齐渲染。

### ② 思考过程（Thinking）流式默认折叠与交互统一（`TurnParts.tsx`）

- **移动端降噪设计**：
  - 移动端定位为「知晓正在思考、思考了多久、完成后可查阅」，无需在小屏幕上全屏滚动大段思考链；
  - `ThinkingBlock` 流式期间**默认折叠为单行状态条**：包含脑子图标 + "Thinking" 品牌中性墨流光 + 秒数实时走表，彻底消除由于 2.5s 节流拉取造成的大段文本突现与高度跳动；
  - **支持手动展开贴底**：流式期间若用户主动点击展开，保留自动滚动贴底能力；流式结束后自动收敛为 "Thought for Ns" 概览行（2026-09-10 补充：收尾不再等落盘 refetch —— 实时正文一旦超出落盘快照覆盖范围即同帧收尾，与桌面 `foldMessage` 契约对齐，见 [04-75](04-75-mobile-chat-stream-interleave-and-ux.md) ⑨）；
  - **全端交互模式对齐**：独立 `ThinkingBlock` 与组内紧凑行 `ThinkRow` 交互规范完全一致，均为默认折叠、点击查看全文。

### ③ 流式正文与落盘三段式无缝交接（`remoteStore.ts` / `SessionPage.tsx`）

- **流式气泡生命周期延展**：
  - `RemoteStore.streamBySession` 扩展 `ended?: boolean` 标记；
  - 当收到 `session.turnEnded` 或 `session.updated`（idle / error / closed）时，**不再立即 `delete streamBySession[sessionId]`**，而是将该条目原地标记为 `ended: true`；
  - `SessionPage` 与 `SideChatOverlay` 中 `useDripText` 的激活条件判定为 `!!stream && !stream.ended`：回合结束瞬间停止节拍滴漏，立即全量定格展示最终累计文本；
  - **自然过渡与覆盖销毁**：`mergeStreamEcho` 利用其既有的前缀对齐能力，在三段式 `refetch` 落盘正文返回时，逐段以落盘消息原位替换流式气泡；当落盘段完全覆盖时，气泡自然销毁；
  - **内存安全清扫**：残留的 `ended` 气泡由新回合开始时的换代以及 `stripStaleActivity`（全量刷新/重连对账）负责安全释放，零内存泄露。

### ④ 跨端发送队列双向 Ack 真实回环确认与状态自愈

- **操作级回环确认（OpId Loopback Ack）**：
  - 移动端发起的 `session.enqueue`、`removeQueued`、`moveQueued`、`steerQueued` 携带唯一 `opId` 转发至主进程；
  - 主进程 `SessionManager` 经 IPC `remote:queue-op` 转发给桌面渲染层，并启动 Promise 等待；
  - 桌面渲染层 `chatStore` 真实执行队列变更后，通过 `remote:queue-op-ack` IPC 发送回执（含 `opId` 与 `ok` 状态）；主进程收到回执后才向移动端返回 RPC 成功响应；
  - 若渲染层无响应、窗口销毁或 5s 超时，RPC 立即返回失败，移动端自动回退至本机兜底队列（`fallbackForClientId`），并在重连时自动恢复派发；
  - 渲染层 `remote.enqueue` 补充 `clientId` 幂等去重防重复入队；
- **计划标记与 Undo 广播一致性**：
  - `markPlanImplemented` 统一收编至 `SessionManager.markPlanImplemented`：先持久化写入磁盘 JSON，再通过 `session:plan-implemented` IPC 通知桌面渲染层同步内存状态与立即落盘，彻底消除二次防抖覆盖复活缺陷；
  - 远程 `session.undo` 成功后主动广播 `session.invalidate`，驱动所有在线手机端即时增量更新消息尾部；
- **手机端时序与输入防丢加固**：
  - 模型与思考深度切换成功的 Toast 调整至 RPC Ack 到达后弹出，消除双 Toast 误报；
  - 队列满 10 条（上限）时拒绝入队，保留输入框内容与已选图片附件草稿，严禁清空丢弃；
  - WebSocket 重连恢复时强制拉取一次 `session.getRuntime`，补齐断线期间遗漏的模型与模式变更推送；
  - 发送对账阶梯（21s）耗尽后，由静默放弃改为明确 Toast 提示用户「发送状态未确认 · 请稍后下拉刷新核对」。

### ⑤ 回退（撤销提问）必须失效流式回显缓存（跨端收口）

- **问题形态**：本模块 §2 ③ 引入的 `streamBySession` ended 缓存只登记了两条释放路径（新回合换代、`stripStaleActivity` 全量刷新清扫），**未登记「回退」**。手机端执行「回退到某提问」时只截断消息窗口（`SessionPage.handleConfirmUndo`），缓存里的旧正文随后被 `mergeStreamEcho` 当作「尚未落盘的回答」重新追加 → **旧回答复活**；且本机回退（截断窗口）与其他手机收到同一次回退（只收到无差别的 `session.invalidate`）两条路径行为不一致。判定为**功能设计遗漏收口**（既有回退流程未覆盖后引入的派生状态 + 跨端两处行为未对齐）。
- **① 缓存失效动作单一真源（`mobile/src/store/remoteStore.ts`）**：新增 `clearStream(sessionId)`，只删目标会话条目、其余会话不受影响；`session.invalidate` 事件**仅在 `reason === 'undo'` 时**调用它 —— 普通工具 / 计划 / 压缩刷新照旧保留 ended 条目，§2 ③ 的「回合收尾无缝交接」行为不受影响。
- **② 回退通知携带明确原因（`src/main/remote/rpcHandler.ts`）**：远程 `session.undo` 成功后广播的 `session.invalidate` 由 `{ sessionId }` 扩为 `{ sessionId, reason: 'undo' }`，覆盖其他在线手机与回包超时（止损）路径。
- **③ 本机回包兜底（`mobile/src/pages/SessionPage.tsx`）**：`session.undo` RPC 成功后再清一次本会话缓存，防通知丢失或乱序时旧回答残留。
- **④ 回归锚点**：三个用例先复现失败（回退后旧回答仍在页面上、undo 通知缺原因、缓存未被清），修复后定向 3 文件 **31 例全绿**；`typecheck:mobile`、`typecheck:tests` 零错误（整链 `npm run typecheck` 被并发会话未提交的 `src/main/app/promptCommandService.ts` 缺失模块阻断，与本改动无关）；按契约 417 **未跑全量**。

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `mobile/src/store/remoteStore.ts` | 修改 | 新增 `clearStream(sessionId)`；`session.invalidate` 仅在 `reason === 'undo'` 时清流式缓存 |
| `mobile/src/pages/SessionPage.tsx` | 修改 | 回退 RPC 成功后本机再清一次流式缓存（通知丢失 / 乱序兜底） |
| `src/main/remote/rpcHandler.ts` | 修改 | `session.undo` 广播 `session.invalidate` 时携带 `reason: 'undo'` |
| `mobile/src/store/remoteStore.streamEnd.test.ts` | 修改 | 新增 1 例：普通 invalidate 保留 ended 缓存、undo invalidate 只清目标会话 |
| `mobile/src/pages/SessionPage.undo.test.tsx` | 修改 | 回退链路用例补入旧回答断言（回退后旧回答不得残留、较早回答保留、缓存清空） |
| `src/main/remote/rpcHandler.attachmentDocs.test.ts` | 修改 | 新增 1 例：`session.undo` 的失效通知必须携带 `reason: 'undo'` |

---

## 3. 关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `mobile/src/hooks/useDripText.ts` | 新增 | 客户端正文流式滴漏平滑 Hook（40ms 匀速释放 + ~320ms 有界排空 + 自适应积压提速 + 非前缀立即对齐 + Unicode 保护） |
| `mobile/src/hooks/useDripText.test.tsx` | 新增 | 6 项单测覆盖渐进释放、低速逐字、大积压加速、换段对齐与 emoji 字符完整性 |
| `src/main/remote/remoteService.ts` | 修改 | `STREAM_FLUSH_MS` 攒批窗口从 600ms 优化至 300ms，提升数据到达密度 |
| `mobile/src/components/TurnParts.tsx` | 修改 | `ThinkingBlock` 流式中默认折叠为状态条，支持手动展开贴底，结束后展示耗时，与 `ThinkRow` 交互统一 |
| `mobile/src/store/remoteStore.ts` | 修改 | `streamBySession` 扩展 `ended` 标记；`turnEnded` 与 `session.updated` 延展流式生命周期；队列满防丢草稿；切换模型 Ack 后 Toast；重连补拉 runtime；发送超时提示 |
| `mobile/src/store/remoteStore.streamEnd.test.ts` | 新增 | 4 项单测验证 turnEnded/idle 标记 ended、自愈清理与新回合换代 |
| `mobile/src/pages/SessionPage.tsx` | 修改 | 接入 `useDripText`；流式气泡定格与无缝覆盖交接逻辑 |
| `mobile/src/components/SideChatOverlay.tsx` | 修改 | 分支副对话流式气泡同步接入 `useDripText` 与 `ended` 无缝交接 |
| `src/shared/types.ts` / `src/shared/ipc.ts` | 修改 | 扩展 `RemoteQueueOpAck` 类型与 `remoteQueueAck` IPC 通道定义 |
| `src/preload/index.ts` / `src/main/ipc.ts` | 修改 | 注册 `remoteQueueAck` IPC 转发与回执处理器 |
| `src/main/engine/SessionManager.ts` | 修改 | 队列四操作引入 `opId` 与 Promise 回执等待；`markPlanImplemented` 统一落盘与广播；undo 广播 `session.invalidate` |
| `src/main/remote/rpcHandler.ts` | 修改 | 队列 RPC 接入 `SessionManager` 回环确认流程 |
| `src/renderer/src/store/chatStore.ts` | 修改 | 队列操作执行后发送 `remoteQueueAck`；`clientId` 幂等去重；`session:plan-implemented` 监听与状态同步 |
| `src/main/engine/SessionManager.remoteQueue.test.ts` | 新增 | 8 项单测覆盖队列 Ack 回执时序、快速失败、超时兜底、幂等去重与标记实施 |
| `AGENTS.md` | 补充 | 沉淀第 22 条「流式正文滴漏平滑与回合收尾无缝交接」与第 23 条「远程发送队列操作回环确认与状态自愈」强制规范 |

---

## 4. 验证与测试

- **单测全量通过**：
  - 新增 `useDripText.test.tsx`（6 例 PASS）；
  - 新增 `remoteStore.streamEnd.test.ts`（4 例 PASS）；
  - 新增 `SessionManager.remoteQueue.test.ts`（8 例 PASS）；
  - 运行全量 Vitest 测试套件：**1321 项测试全部 PASS**（0 failed，0 skipped）。
- **类型检查与生产构建**：
  - 全项目双配置类型检查：`npm run typecheck`（`typecheck:node` + `typecheck:web` + hooks-guard 161 个文件）零错误通过；
  - 移动端类型检查：`npx tsc --noEmit -p mobile/tsconfig.json` 零错误通过；
  - 桌面端生产构建：`npm run build` 打包成功；
  - 移动端生产构建：`cd mobile && npm run build` 打包成功（315 modules 优化产出）。
- **真机与场景体验验证**：
  - 真实长回答流式输出验证：正文以 ~40ms 节奏匀速打字机上屏，消除 600ms 大段突顿；
  - Thinking 过程验证：流式中恒定保持单行优雅流光与秒数计时，展开后实时跟随贴底，结束后折叠为耗时；
  - 回合收尾交接验证：长文本输出完毕时，正文从流式到落盘无任何闪烁、白屏或回退至工具列表的空窗；
  - 跨端队列可靠性验证：桌面窗口 reload 期间手机端排队消息正确快速失败并转入本机兜底队列，桌面恢复后自动派发。

> [← 返回总览](../index.md)
