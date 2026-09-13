# 4.174 向用户提问自定义回答全链路持久化与状态机闭环 · SessionManager answeredNote 记账与 '__note__' 哨兵 · Kimi KAP permission.resolved note 透传 · 根除无预设选项自定义作答误判已跳过

## 1. 概述与背景

在向用户提问卡片（`ask_user`，由引擎下发提问流程如 Kimi KAP questions、Opencode question 等驱动）的实际使用中，用户在手机端（`mobile/src/components/ApprovalCard.tsx`）或桌面端（`QuestionRecordCard`）面对多步或单步问题时，经常不选择模型给出的预设选项，而是在输入框中键入自定义说明/回答（自由文本答案，作为 `note` 字段）并点击发送。

在真实排查场景中，用户在手机端向模型回答问题（如第 3/3 题）时键入了自定义文本答案并提交，但回到会话页面或刷新后，该提问卡片却显示为灰色的**「已跳过」**，输入的内容未在历史卡片中留下任何痕迹。

经深层日志追踪与落盘数据分析，真实链路表现如下：
1. **手机端发送载荷正常**：移动端通过 `approval.respond` RPC 正确上报了 `{ optionId: null, note: "用户键入的内容" }`；
2. **模型端成功接收并推进**：Kimi KAP 适配器成功将该作答转换为原生 `kind: 'other'` 结构提交给引擎服务端，AI 成功拿到用户文本并正常完成了后续回合；
3. **卡片展示状态与落盘状态全部失真**：由于用户未选择预设选项，`optionId` 为 `null` / `undefined`。旧架构中主进程（`SessionManager`）、引擎适配器（`KimiKapAdapter`）以及渲染层状态机（`chatStore`）仅规划了预设选项 ID（`optionId`）的流转与定格，缺少纯自由文本回答（`note`）的持久化与状态闭环，导致卡片在落盘和事件回传时因无 `optionId` 粗暴退化为 `__cancelled__`（取消/跳过），原答案在持久化消息与卡片回显中彻底丢失。

本功能属**功能设计遗漏收口**：补齐「纯自由文本回答（带 note、无 optionId）」在主进程消息台账持久化、适配器事件回传与渲染层状态机的全链路闭环，确立 `'__note__'` 哨兵状态与 `answeredNote` 权威字段，彻底消除自定义回答被误标为已跳过的缺陷。

---

## 2. 根因分析

此前向用户提问流程的设计中存在三处关键状态断层：

1. **主进程 `SessionManager.answerPermission` 遗漏本地消息落盘**：
   - 旧代码在收到 `answerPermission(sessionId, requestId, optionId, note)` 调用时，仅仅将调用透传给底层引擎适配器（`this.require(sessionId).adapter?.answerPermission(requestId, optionId, note)`），并未在主进程本地消息台账中将 `cleanNote` 写入 `messages.json` 的对应 `ask_user` 卡片；
   - 一旦引擎异步事件下发滞后或未带 `note`，或者手机端通过 RPC 回退拉取消息，磁盘中的 `answeredNote` 依然为空；且因 `optionId` 为空直接落成 `answeredOptionId: '__cancelled__'`;
2. **引擎适配层 `KimiKapAdapter` 派发事件缺失 `note` 字段**：
   - 在 Kimi KAP 通道中，`answerPermission` 处理 `flow.answers` 时虽然将 `noteText` 包装为 `{ kind: 'other', text: noteText }` 存入流程账本并提交给 API，但其后向主程序派发 `permission.resolved` 事件时，代码仅写了：
     ```ts
     this.emit({ type: 'permission.resolved', requestId, optionId });
     ```
     丢失了 `note: noteText`，导致下游渲染层根本无法得知该次审批到底携带了何种自定义说明；
3. **渲染层 `chatStore` 状态机无选项即判跳过**：
   - 渲染层 `chatStore.ts` 的 `permission.resolved` 事件 reducer 此前仅根据 `event.optionId` 赋值：
     ```ts
     return { ...m, answeredOptionId: event.optionId ?? '__cancelled__', resolvedAt: now };
     ```
     当 `event.optionId` 为 `undefined` 时，无条件退化为 `'__cancelled__'`；
   - 桌面端本地乐观应答 `answerPermissionTo` 同样存在直接将 `optionId ?? '__cancelled__'` 写入卡片的缺陷。

---

## 3. 核心设计与实现细节

### 3.1 主进程落盘防御与 `'__note__'` 哨兵机制（`src/main/engine/SessionManager.ts`）

在 `SessionManager.answerPermission` 入口增加即时消息落盘与清洗：
- 当存在有效 `cleanNote = note?.trim()` 或 `optionId !== undefined` 时，立即更新内存与磁盘中的 `ask_user` 消息条目；
- 若未选择预设选项（`optionId` 缺省），但提供了非空 `cleanNote`，将 `answeredOptionId` 赋予专用的 `'__note__'` 哨兵值（若已有非跳过选项则保留原选项，杜绝误置为 `'__cancelled__'`）；
- 将 `cleanNote` 持久化落入 `m.answeredNote` 并盖上 `resolvedAt: Date.now()` 时间戳：
  ```ts
  const cleanNote = note?.trim();
  if (cleanNote || optionId !== undefined) {
    try {
      const all = this.getMessages(sessionId);
      let changed = false;
      const next = all.map((m) => {
        if (m.kind === 'ask_user' && m.requestId === requestId) {
          changed = true;
          return {
            ...m,
            answeredNote: cleanNote || m.answeredNote,
            answeredOptionId:
              (Array.isArray(optionId) ? optionId[0] : optionId) ??
              (cleanNote ? (m.answeredOptionId && m.answeredOptionId !== '__cancelled__' ? m.answeredOptionId : '__note__') : '__cancelled__'),
            answeredOptionIds: Array.isArray(optionId) ? optionId : m.answeredOptionIds,
            resolvedAt: Date.now(),
          };
        }
        return m;
      });
      if (changed) void this.saveMessages(sessionId, next);
    } catch {
      /* best effort */
    }
  }
  ```

### 3.2 引擎适配器事件透传补齐（`src/main/engine/kimi/KimiKapAdapter.ts`）

- 在 `KimiKapAdapter.answerPermission` 的 `this.questionSteps` 消费分支中，向渲染层广播的 `permission.resolved` 事件补齐 `note: noteText` 载荷：
  ```ts
  this.emit({ type: 'permission.resolved', requestId, optionId, note: noteText });
  ```
- 确保引擎通道在消费 `other` 答案的同时，即时通过事件驱动将回答文本传递给前端与移动端观测层。

### 3.3 渲染层状态机 `effectiveNote` 识别与定格（`src/renderer/src/store/chatStore.ts`）

1. **乐观应答 `answerPermissionTo` 改造**：
   - 处理提问卡作答时，单选项 ID 回退值区分是否有 `cleanNote`：有则定格为 `'__note__'`，无则为 `'__cancelled__'`;
   - 卡片立即写入 `answeredNote: cleanNote || m.answeredNote`；
2. **事件归约 `permission.resolved` 改造**：
   - 提取 `effectiveNote = event.note?.trim() || m.answeredNote`；
   - 当 `event.optionId` 为空时，若 `effectiveNote` 存在，则保持或置为 `'__note__'`，仅在既无选项亦无说明时才收敛为 `'__cancelled__'`;
   - 卡片保留 `answeredNote: effectiveNote`，确保流内记录卡（`QuestionRecordCard`）能够直接渲染 `Other: <用户原话>`。

---

## 4. 研发与设计规范沉淀

在根目录 `AGENTS.md` 沉淀第 108 条契约：
- **向用户提问自定义回答全链路持久化与状态机闭环契约（强制）**：向用户提问卡片（`ask_user`）支持自定义自由文本作答（`note` / `Other`），在主进程（`SessionManager.answerPermission`）、引擎适配层与渲染层（`chatStore`）必须形成完整闭环：用户未选预设选项直接提交自定义回答时，主进程必须持久化 `answeredNote` 并赋予 `'__note__'` 哨兵状态（`answeredOptionId = '__note__'`），引擎适配器（如 `KimiKapAdapter`）在派发 `permission.resolved` 事件时必须完整透传 `note` 字段，渲染层必须优先按 `effectiveNote` 定格展示为自定义回答内容，严禁因缺省选项 ID 将用户的自定义输入误判为取消或已跳过（`__cancelled__`）。

---

## 5. 验证结果

1. **单元测试回归**：
   - 针对 `SessionManager.answerPermission` 的自定义回答持久化链路执行单测：
     ```bash
     npx vitest run src/main/engine/SessionManager.askUser.test.ts
     ```
     测试套件 `src/main/engine/SessionManager.askUser.test.ts`（2 项测试）100% 全部通过，验证了单传 `note` 时 `answeredNote` 成功写入且 `answeredOptionId` 自动标记为 `'__note__'`；
2. **全工程类型检查**：
   - 运行双端静态检查与 AST 守卫：
     ```bash
     npm run typecheck
     ```
     `typecheck:node` 与 `typecheck:web` 零错误通过，193 个 hooks-guard 规则全部合格。
