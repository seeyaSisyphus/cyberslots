# 04-290 上下文超窗提示「状态化」重构与历史公告剥离（双端行条 + 派生状态即时显隐 + 加载期历史自愈 + 契约 272）

## 1. 背景与用户诉求

用户在会话中切换模型时报障：
> 「我切到短上下文模型报红线这个（`⚠ 当前上下文占用 571k 已超过新模型窗口 200k，继续使用可能报错，建议先压缩。`），然后我改成大上下文模型（如 1M 窗口），这段话还在，容易引起误解。该怎么设计？」

用户期望：
1. 换回大窗口模型后，超窗告警应该立刻消失，而不是像一条死消息一样永久粘在对话流里。
2. 即使做了上下文压缩，释放了 token，此前的那条告警也应该消除。
3. 界面上应提供清晰且合法的出路（「立即压缩」或「换大模型」），且不支持压缩的引擎不应诱导点击必败按钮。

---

## 2. 根因剖析（功能设计遗漏）

**核心缺陷：将「派生状态（State）」错误物化并持久化为「不可逆历史消息（Event）」。**

1. **机制失配**：超窗并不是会话历史中发生的某个具体事件（如「用户发送了消息」、「AI 完成了回复」），而是当前占用 `used` 与当前所选模型窗口 `size` 两个变量之间随时变化的**瞬态派生状态**（`used > size`）。
2. **旧实现硬伤（2026-08-12 遗留）**：旧版在 `SessionManager.syncContextWindowForModel` 切模型逻辑中，一旦检测到 `used > size`，立即调用 `appendSystemNote()` 组装一条 `kind: 'system'` 的 `UnifiedMessage` 强行写入 `messages.jsonl`。
3. **副作用与误导**：写入消息库后，该告警永久成为聊天气泡历史流的一部分。随后无论用户换多大的模型（如 1M、2M），或者调用 `/compact` 将上下文压缩至安全水位，那条 `⚠ 当前上下文占用 571k...` 依然横亘在会话尾部，严重误导用户认为当前大模型依然无法使用。

---

## 3. 架构设计与改动方案

重构遵循状态化核心原则：**状态归状态（实时派生、同帧显隐），历史归历史（纯净留痕、永不污染）。**

```
                     ┌──────────────────────────┐
                     │   used > current_size    │
                     └─────────────┬────────────┘
                                   │
              ┌────────────────────┴────────────────────┐
              ▼                                         ▼
   【桌面端 TopRails】                      【移动端 SessionRails】
   ContextOverflowRail                      ContextOverflowPill
   - 排在 ShadowGit 与 Changes 之间          - 纯净单行通栏，不嵌套 Box
   - 换大模型（ModelPicker 展开）            - 换大模型（ModelEffortPicker 展开）
   - 立即压缩（capabilities.compact 门控）    - 立即压缩（capabilities.compact 门控）
   - 点击 X 关闭（窗口+10k桶签名记忆）        - 左滑隐藏（带 4.5s 撤销 Toast）
              │                                         │
              └────────────────────┬────────────────────┘
                                   ▼
                   【状态解除自动重置记忆】
     - 切换回大窗口模型 或 压缩成功（used <= size）
     - 清除 dismissedContextOverflow / ctxOverflowDismissed
     - 下次再次超窗时作为新状态重新提示
```

### 3.1 状态判据与签名纯函数收拢（`src/shared/contextWindowNotice.ts`）

双端共享同一真源，严禁各写一套判据：
- `isContextOverflow(used, size)`：
  - 严格超出才判定为超窗（`size > 0 && used > size`）。
  - 恰好贴满（`used === size`）不算超窗（此时依然允许发送，交由引擎或满窗确认拦截）。
  - 任意参数缺失、非有限数字、或 `size <= 0`（窗口未知）一律返回 `false`（不猜不虚假告警）。
- `contextOverflowSignature(used, size)`：
  - 返回 `${Math.round(size)}:${Math.floor(used / 10_000)}`。
  - 窗口取精确值：切换为不同窗口的新模型必须产生全新签名，立即打破之前的关闭记忆。
  - 占用取 10k 桶：流式输出期间 `used` 每 token 都在递增，按 10k 粗粒度分桶可防止打字流式过程中行条疯狂反复弹出；只有当占用显著恶化（跨越 10k）才重新唤醒提示。
- `isLegacyContextOverflowNote(text)`：
  - 精确匹配历史写入的中英文前缀（`⚠ 当前上下文占用 ` 与 `⚠ Current context (`）。
  - 用于加载期自愈剥离，不误伤正文引用与正常系统公告。

### 3.2 主进程断绝消息写入与历史收敛自愈（`src/main/engine/SessionManager.ts`）

1. **彻底移除 `appendSystemNote`**：
   - `syncContextWindowForModel` 彻底剔除向 `appendSystemNote` 派发系统公告的逻辑。
   - 目录或习得窗口更新后，仅向渲染层和移动端广播 `{ type: 'usage.update', used, size, origin: 'model-switch' }` 桥接帧，驱动 ContextRing 和输入框上方行条即时重算。
2. **加载期收敛剥离历史残留（`reconcilePersistedMessages`）**：
   - 依照契约 210（收敛唯一真源在主进程消息库，视图层水合禁改判），在会话初始化加载或恢复会话执行消息收敛时，尾扫历史消息。
   - 凡命中 `m.kind === 'system' && isLegacyContextOverflowNote(m.text)`，当场剥离丢弃并不写回磁盘脏标记，重启或进入会话自动消除历史残留红线。

### 3.3 桌面端行条交互与出路（`src/renderer/src/components/ContextOverflowRail.tsx`）

1. **容器挂载**：在 `Composer.tsx` 的 `TopRails` 体系中挂载，垂直顺序严格排在 `ShadowGitRail`（改动回退失效）之后、`ChangesBar`（文件改动）之前。
2. **出路闭环**：
   - **立即压缩**：受 `capabilities.compact !== false` 门控（不支持压缩的引擎隐藏该按钮）；点击触发 `compactSession(sessionId)`，执行期间按钮即时进入 `compacting` 置灰动效（`BrandSpinner` + `压缩中…`）防重重入。
   - **换大模型**：独立按钮，整行点按时互不干扰；点击触发 `useChatStore.getState().requestModelPicker(sessionId)`，通过自增 nonce 驱动 Composer 内的 `ModelPicker` 瞬间就地展开。
   - **手动关闭与记忆**：右上角配备 X 按钮，点击记录 `${sessionId} -> signature` 到 `localStorage`（键 `cs.contextOverflowDismissed`）；已归档会话安全禁用写操作。

### 3.4 移动端胶囊交互与能力门控（`mobile/src/components/ContextOverflowPill.tsx`）

1. **容器挂载**：在 `SessionPage.tsx` 的输入框上方 rails 区域渲染，遵循移动端去硬线与极简排版规范。
2. **手势与关闭**：
   - 基于 `SwipeRail` 支持左滑手势隐藏，滑动露出隐藏动作并在松手后弹出 4.5s 撤销 Toast；
   - 本地写入 `ctxOverflowDismissed` 映射并持久化。
3. **能力门控与行动引导**：
   - 提取 `capabilities?.compact !== false` 门控：不支持的引擎（如 DeepSeek Harness、Antigravity）隐藏「立即压缩」按钮，仅保留「换大模型」入口，避免误导用户触发必败 RPC；
   - 点按「换大模型」通过 `useRemoteStore.getState().requestModelPicker(sessionId)` nonce 驱动 `ModelEffortPicker` 贴底抽屉直接展开。

### 3.5 状态解除自动清空关闭记忆（闭环对账）

- 无论是桌面端 `chatStore.clearOverflowDismissIfResolved` 还是移动端 `remoteStore.clearCtxOverflowDismissIfResolved`：
  - 在 `usage.update`、`syncUsageContextWindow`、`setRuntime` 及 `session.runtime` 事件到达时；
  - 只要满足 `size > 0` 且 `!isContextOverflow(used, size)`（占用已降至安全线以内或切换为大模型）；
  - 自动从内存和 `localStorage` 中清理掉此前该会话记录的关闭签名；
  - 确保未来用户若再次切回极小模型超窗时，行条能作为一次全新事实再度可靠浮现。

---

## 4. 研发规范固化

根目录 `AGENTS.md` 已沉淀并强制遵循第 272 条契约：
- **上下文超窗提示「状态化」契约（强制）**：
  `used > size` 是派生状态，随模型切换 / 压缩完成实时翻转，严禁写进对话流。表达面统一为输入框上方行条（桌面 `ContextOverflowRail` 与手机端 `ContextOverflowPill`），就地提供「换大模型」与「立即压缩」两条出路，压缩入口受 `capabilities.compact` 前置门控，状态解除即清关闭记忆，存量历史残留由加载期收敛剥离。

---

## 5. 验证与测试集

1. **共享纯函数单元测试（`src/shared/contextWindowNotice.test.ts`）**：
   - 超出判定：`571k > 200k` 为 true，`200k === 200k` 为 false（贴满放行），小占用为 false。
   - 异常容错：`size <= 0`、`undefined`、`null`、`NaN` 恒返回 false。
   - 切大模型翻转：同一份 `571k` 占用，在 200k 下为 true，在 1M 下翻转为 false。
   - 签名稳定性：桶内（`571k` 与 `579.9k`）签名一致；跨桶（`580k`）签名改变；换窗口（200k vs 205k）签名改变。
   - 历史残留识别：精准匹配中英文历史前缀，不误伤正常系统通知或普通文本引用。
2. **主进程引擎状态机与剥离测试（`src/main/engine/SessionManager.contextWindow.test.ts`）**：
   - 切短模型超窗断言：桥接帧正常出站驱动 UI，但 `session.noteAppended` 绝不触发，消息库零系统消息写入。
   - 切大模型恢复断言：状态自然复位，历史零残留。
   - 历史遗留剥离断言：包含历史超窗公告的坏消息流在 `getMessages` 加载期被安全清洗，前后正常消息完整保留。
3. **桌面端组件测试（`src/renderer/src/components/ContextOverflowRail.test.tsx`）**：
   - 覆盖超窗显隐、换大模型 nonce 派发、立即压缩在途置灰、手动关闭记忆与归档只读守卫。
4. **移动端组件测试（`mobile/src/components/ContextOverflowPill.test.tsx`）**：
   - 覆盖手机端状态胶囊渲染、左滑隐藏与撤销、能力门控不支持压缩时隐藏压缩入口。
