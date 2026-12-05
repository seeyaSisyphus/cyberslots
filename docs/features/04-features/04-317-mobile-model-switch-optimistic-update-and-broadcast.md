# 4.317 移动端模型切换即时乐观更新与主进程广播通知闭环（解决 omp 切模型点击无反应须回首页才刷新 · 契约 317）

> 2026-10-02 落地 · 手机端切换模型（如在 omp 引擎会话中从 gemini 切换至 glm）点击后工具栏无任何响应，退回首页再进入对话才显示新模型；延迟极低时依然稳定复现。根因为双端通知与更新链路的**双重设计遗漏**：主进程 `SessionManager.setModel` 成功后遗漏了与 `setEffort` 同构的 `noteRuntimeSnap` 快照记录与 `forward('session.meta', { modelId })` 广播链路；手机端 `SessionToolbar.tsx` 的模型选择器缺少本地即时乐观更新与失败对账机制。属功能设计遗漏收口（与 §4.53 手机 PWA 远程控制、§4.70 手机端 Composer 同构同源）。

## 背景与根因

### 1. 现象复现与用户报障
用户在手机端打开 omp 引擎会话（如「CyberSlots 内容搜索交互设计」），当前模型为 gemini，在顶栏模型选择器中切换为 glm：
- 点击目标模型后，选择器浮层关闭，但顶栏模型名称依然停留在旧模型（gemini），没有任何在途或更新反馈，体感如同「点击没反应」；
- 用户退出该对话返回首页，再重新点进该对话时，顶栏模型正确显示为新切换的 glm；
- 即便在局域网内极低网络延迟下，该问题依然 100% 出现。

### 2. 双端链路诊断与根因剖析（功能设计遗漏）

排查确认该问题并非瞬态网络丢包或并发竞态，而是**主进程广播缺失与移动端纯被动等待的双重功能设计遗漏**：

1. **主进程广播与运行时快照缺失（`SessionManager.ts`）**：
   - 查看 `SessionManager.ts` 中的 `setModel` 实现：当底层适配器切换模型成功后，代码直接更新了本地会话元数据 `s.meta.modelId = modelId` 并持久化 `this.persistMetas()`；
   - 但**完全漏掉了向远程客户端广播元数据更新**；对比同一文件紧随其后的 `setEffort` 方法，后者在更新后明确执行了：
     ```ts
     this.noteRuntimeSnap(sessionId, { thinking: { current: effort } });
     this.forward(sessionId, { type: 'session.meta', patch: { id: sessionId, effort } });
     ```
   - 在 `setModel` 中缺少 `noteRuntimeSnap` 和 `forward('session.meta')`，导致 `remoteService` 的 `buildRuntimeView` 内部 `runtimeSnaps` 仍保留着旧的 `models.current`。而 `buildRuntimeView` 的取数优先级是 `c.models ?? snap?.models ?? { current: meta.modelId }` —— 内存快照优先级高于 `meta`，在引擎没有自发派发新的 `models.update` 事件前，远程服务向手机端下发的 runtime 状态始终是陈旧的旧模型。

2. **手机端缺乏即时乐观更新与失败自愈（`SessionToolbar.tsx`）**：
   - 移动端 `SessionToolbar.tsx` 的 `ModelPicker` 与 `ModelEffortPicker` 在用户点选模型后，纯被动发起异步 RPC 调用 `client.call('session.setModel', { sessionId, modelId: id }, 60_000)` 并等待 Promise 完成；
   - 切换模型底层常伴随引擎后台握手与模型目录水合（如 `omp models --json` 探测，耗时数秒），在网络往返完成前界面没有任何乐观更新，用户视觉上完全感知不到切换动作已经触发；
   - 此外，旧代码缺乏失败对账机制，若仅做简单的本地硬回滚，在用户快速连点 A→B 切换时，A 的网络延迟失败容易覆盖 B 的最新成功状态。

3. **回首页再进为何能够恢复**：
   - 用户退回首页再进入对话时，`SessionPage` 的生命周期会触发重新连接与 `session.runtime` / `warmUp` 请求；
   - 重新请求促使主进程重新读取最新的 `s.meta.modelId` 并水合目录，手机端此时才重新拿到包含新模型的 runtime 视图，给用户造成“退回首页才生效”的错觉。

---

## 落地细节

### ① 主进程：快照记录与元数据广播补齐（`src/main/engine/SessionManager.ts`）

在 `SessionManager.setModel` 成功完成底层适配器调用与本地 meta 赋值后，对齐 `setEffort` 补齐快照记录与广播：

```ts
// 适配器空闲挂起/未启动时不会有任何 models.update 发出（乐观回发只挂在
// adapter.setModel 尾部），事件喂的两层快照（runtimeSnaps / 远端
// runtimeCache）停留在旧模型、且在 buildRuntimeView 里优先级高于 meta —
// 手机端切模型「点了没反应」，回首页再进要靠 warmUp 重启引擎才恢复
// （2026-10-01 实测）。成功路径与 setEffort 同形：补快照 + 广播 meta
// 补丁，不依赖乐观更新的消费端（手机 runtime 投影）即时对齐；失败路径
// 引擎状态未变、两层快照本就是旧值，无需回滚。
const knownModels = this.runtimeSnaps.get(sessionId)?.models;
this.noteRuntimeSnap(sessionId, {
  models: { current: modelId, available: knownModels?.available ?? [] },
});
this.forward(sessionId, { type: 'session.meta', patch: { modelId } });
this.persistMetas();
```

通过这一改动，`remoteService` 在收到 `session.meta` 补丁后，自动更新 `cached.models.current`，并即时向手机端推送最新 `session.runtime` 帧，确保双端状态同源同步。

### ② 移动端：工具栏即时乐观更新与 loadRuntime 对账（`mobile/src/components/SessionToolbar.tsx`）

1. **`ModelPicker` 乐观更新**：
   - 引入 `setRuntime = useRemoteStore((s) => s.setRuntime)`；
   - 点击选择模型后，优先从 `runtimeBySession[sessionId]` 读取当前状态，立即乐观更新本地内存中的 `models.current = id`；
   - 消除等待 RPC 往返期间的点击卡顿感，界面即点即变；
   - 失败分支不采用本地硬回滚，改为调用 `loadRuntime(sessionId).catch(() => {})` 触发服务端权威对账，彻底规避快速连续点击时的竞态覆盖风险：

   ```tsx
   // 乐观更新选择器文字（桌面 chatStore.setModel 同款 rationale）：RPC
   // 链路含目录水合，慢时体感「点了没反应」。失败不本地硬回滚 —— 改走
   // loadRuntime 对账（服务端仍是旧模型），避免快速连点 A→B 时 A 的
   // 失败回滚掉 B 的成功。
   const prev = useRemoteStore.getState().runtimeBySession[sessionId];
   if (prev?.models) setRuntime(sessionId, { ...prev, models: { ...prev.models, current: id } });
   void client
     .call('session.setModel', { sessionId, modelId: id }, 60_000)
     .then(() => onToast(t('success')))
     .catch(() => {
       onToast(t('failed'));
       void loadRuntime(sessionId).catch(() => {});
     });
   ```

2. **`ModelEffortPicker` 保持同构**：
   - 在紧凑底栏的复合选择器 `ModelEffortPicker.onPick` 中应用完全相同的乐观更新 + 失败 `loadRuntime` 对账逻辑，保证全场景一致性。

### ③ 研发规范沉淀（`AGENTS.md`）

根目录 `AGENTS.md` 沉淀第 317 条契约：
- **317. 移动端切模型即时乐观更新与主进程广播对齐契约（强制）**：移动端模型选择器（`ModelPicker` / `ModelEffortPicker`）切换模型时必须先通过 `setRuntime` 执行即时乐观更新（消除 RPC 目录水合与进程握手耗时导致的「点击无反应」滞后体感），RPC 失败通过 `loadRuntime` 权威对账自愈（严禁硬回滚以防快速连选 A→B 时 A 的失败覆盖 B 的成功）；主进程 `SessionManager.setModel` 成功后必须与 `setEffort` 同构执行 `noteRuntimeSnap` 更新 `models.current` 快照，并通过 `forward('session.meta', { modelId })` 广播元数据补丁，彻底消除跨端 runtime 投影脱节导致的「切换模型后界面无反应、回首页再进才刷新」假死缺陷。

---

## 改动文件

- `src/main/engine/SessionManager.ts`（`setModel` 成功路径补齐 `noteRuntimeSnap` 快照与 `forward('session.meta')` 广播）
- `src/main/engine/SessionManager.setModel.test.ts`（新增：针对 `setModel` 快照更新与公告对齐的回归测试）
- `mobile/src/components/SessionToolbar.tsx`（`ModelPicker` 与 `ModelEffortPicker` 增加 `setRuntime` 乐观更新与失败 `loadRuntime` 对账）
- `AGENTS.md`（沉淀第 317 条契约）
- `docs/features/index.md`（总指引更新追加条目与最后更新记录）
- `docs/features/00-changelog.md`（更新记录同步追加条目与最后更新记录）
- `docs/features/04-features/README.md`（模块总表登记 4.317 模块文档）

---

## 验证与测试

1. **回归单测**：
   - 执行 `npx vitest run src/main/engine/SessionManager.setModel.test.ts`：**3/3 PASS**；
   - 验证无适配器场景、适配器在场场景下，`setModel` 均能正确更新 `runtimeSnaps` 并通过 `forward` 派发 `session.meta` 补丁在 `flushBatch` 后被事件监听器准确捕获。
2. **类型检查**：
   - `typecheck:node` 与 `typecheck:mobile` 零错误通过。
3. **改动面检查**：
   - `npm run scope:check` 验证本次修复涉及文件零越界。
4. **待用户实测**：
   - 手机端打开 omp 引擎会话，点击顶栏模型选择器切换模型（如 gemini → glm）；
   - **预期**：点击后顶栏模型名立即更新为 glm，无需退回首页再进入对话；切换失败时自动回滚对账。

---

## 2. 执行中切模型的「生效说明」与桌面端同款（2026-10-08，功能设计遗漏补齐，契约 311 + 373）

> 用户反馈：「执行中切换模型桌面端不是有个通知吗？手机端也要一样的通知而不是现在的『操作成功』」。

### 2.1 根因（同一份「生效时机」信息只规划了桌面端）

桌面端在执行中（`running` / `awaiting`）切「模型 / 思考档 / 权限」时，经 `chatStore.raiseSettingEffectNotice(engine, item)` 弹一张 `SettingEffectToast` 悬浮卡（`src/renderer/src/components/SettingEffectToast.tsx`），明确说出这次切换是「已热切到引擎会话」还是「下次提问生效」。手机端两条切模型路径（`ModelPicker` / `ModelEffortPicker`）成功后**恒弹中性的「操作成功」**，用户无从判断切换是否已经落地、当前回合会不会受影响 —— 属**功能设计遗漏**（同一份信息只按桌面端规划过，手机端整条提示面缺失）。

### 2.2 判定下沉单一真源（`src/shared/modelSwitchEffect.ts` 新建 · 契约 311）

「哪些引擎会话级热切」原先在桌面渲染层**就地硬编码引擎名列表**（`engine === 'claude' || engine === 'omp' || engine === 'kimi'`），正是契约 311 点名的静默退化形态（漏改不报错，只静默套用别家语义）。现收敛为：

```ts
export type ModelSwitchEffect = 'hot' | 'next-turn';
export const MODEL_SWITCH_EFFECT: Record<EngineId, ModelSwitchEffect> = {
  kimi: 'hot',
  codex: 'next-turn',
  opencode: 'next-turn',
  omp: 'hot',
  antigravity: 'next-turn',
  claude: 'hot',
  dsh: 'next-turn',
};
export function modelSwitchEffect(engine: string | undefined): ModelSwitchEffect; // 未知引擎 = 'next-turn'
export function modelSwitchIsHot(engine: string | undefined): boolean;
```

逐引擎判据（证据在各适配器 `setModel` 的实现注释里）：

- `claude` —— 进程存活时发 `control_request{ subtype: 'set_model' }`（运行中热切；未起进程则下次 spawn 生效）；
- `omp` —— `unstable_setSessionModel`，失败两段式降级到 `setSessionConfigOption(configId|optionId)`；
- `kimi` —— `POST /sessions/{id}/profile` 写 `agent_config.model`（服务端会话级热切）；
- `codex` —— 适配器自陈「Applied on the next turn/start; codex has no hot-switch RPC」；
- `opencode` —— 适配器自陈「下一次 prompt 生效（会话级切换在 syncSessionSelection 统一做）」；
- `antigravity` —— headless 每回合一个进程，`setModel` 只记账 + 广播（冻结面：只如实登记，不改其行为）；
- **`dsh` —— 保守登记 `next-turn`**：dsh 确有 `session/selectModel` 端点，但 `DshAdapter.setModel` 只在「已建会话 ∧ 模型值是 `provider/model` 复合 slug」时才真下发，且下发失败仅记 `compatAudit` 不阻断（不承诺已生效）⇒ 文案上按「下次提问生效」处理。**宁可少说一句「已热切」，绝不谎报已生效**（与 `SettingEffectToast` 既有的「宁保守不误报」口径一致）。

未知引擎一律回落 `next-turn`，与旧渲染层兜底逐字一致。桌面 `SettingEffectToast` 改消费该表（硬编码引擎名列表删除）。

> 说明：这里判的是**提示文案口径**（敢不敢承诺「已生效」），不是「引擎有没有这个协议面」，故不进 `@shared/engineCapabilities` 的能力面表（那里管的是「声明 ↔ 实现 ↔ 消费点」三态对账）。

### 2.3 手机端接线（`mobile/src/components/SessionToolbar.tsx`）

两条切模型路径成功后按**会话忙碌态**分流：

| 会话状态 | 提示 | 文案键 |
| :--- | :--- | :--- |
| 执行中（`running` / `awaiting`） | 生效说明（停留 4.5s，与子代理生效提示同口径） | `settingEffectModelHot` / `settingEffectModelNextTurn` |
| 空闲（含 `starting` / 投递在途） | 保留既有中性反馈 | `success` |

忙碌判定的单一来源：`ModelEffortPicker` 新增可选 `busy` prop —— **2026-12-05 收口**：主会话由 `SessionPage` 传 `sessionRunning`（`running || awaiting`，不再用含 `sending` / `dispatching` 的 `turnBusy`；同排 `ContextRing` 仍用 `turnBusy`），sidechat 由 `SideChatOverlay` 传层内 `turnActive = running && !starting`（**分支会话不在会话列表里，store 查不到它的 status，缺省判定会误判成空闲**；层内实时维护 `starting` 并给 `getMeta` 加请求序号与回合代次，过期成功回包 / 过期 4004 / `turnEnded` 后迟到的无 `turnId` 工具边沿都不算进行中）；未传时按会话列表 `status` 取。与桌面 `effectBusy` 同口径：`starting` / 投递在途不算忙碌（那时切换天然对即将起跑的回合生效，不需要说明）。**同轮收口**：思考档也走同一生效说明（`settingEffectEffortNextTurn`，停留 4.5s），手机端模型 / 思考档 / 权限 / 子代理四条写路径全部收进 `mobile/src/services/sessionSettingController.ts`，`ModeSwitch` 不再直连 `session.setMode`（详见 §4.371）。

i18n 四处齐备（`mobile/src/i18n/` 的 `zh.ts` / `en.ts` / `types.ts`，端间同键同占位符，契约 206）；手机端文案按契约 25 保持紧凑（单行 toast 胶囊，不与桌面卡片逐字相同）。

### 2.4 验证

- `src/shared/modelSwitchEffect.test.ts` —— 表覆盖全引擎 / 热切清单与适配器实现一致（`claude` / `kimi` / `omp`）/ dsh 保守 / 未知引擎兜底 / 两态穷举；
- `src/renderer/src/components/SettingEffectToast.engineCopy.test.tsx` 新增「模型项文案」段 —— 逐引擎文案（热切 3 家 / 无热切换 4 家 / 未知引擎保守）+ **源码扫描断言**「渲染层不得再出现引擎名比较」；
- `mobile/src/components/SessionToolbar.modelSwitchNotice.test.tsx` 4 例 —— 热切引擎 / 无热切换引擎 / 空闲中性 / 未传 `busy` 时按会话状态兜底；
- **契约 203 可失败性自检三连**：① 两条手机端提示回退成 `onToast(t('success'))` → 3 例精准转红；② `dsh` 改 `hot` → 共享表与桌面文案 3 例转红；③ 桌面判定改回硬编码引擎名 → 源码扫描断言转红（三条验证后均已还原）；
- `npm run typecheck`（node + web + mobile + hooks-guard / check-reuse / ui-guard / agents-md / notes-guard）与 `npm run build:mobile` 全绿；相关套件 10 文件 194 例通过；`npm run scope:check` 零越界。

### 2.5 待用户实测

手机端开会话发一条会跑一会儿的任务，**执行中**点模型胶囊换模型：`claude` / `omp` / `kimi` 会话应弹「已热切：下一次模型调用即用新模型（回合不中断）」、`codex` / `opencode` / `dsh` 会话应弹「下次提问生效：下一条消息起换模型」（不再是「操作成功」）；等会话空闲再切仍为「操作成功」；同刻桌面端弹的仍是原卡片，两端说法一致。
