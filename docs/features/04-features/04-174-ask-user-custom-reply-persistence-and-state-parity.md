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

## 4bis. 追加：桌面端「自定义回答」引擎门控收敛为能力面单一真源（2026-10-01，功能设计遗漏收口）

**用户诉求**：在桌面端 **dsh 引擎**会话里，模型弹出「模型提问」卡，用户在卡片底部输入**自定义回答**（自由文本）并回车 —— 卡片却显示**「已跳过」**、引擎侧报 `ask_user_question failed`，而用户敲的那段文字跑到了输入框上方的**「等待发送」队列**里。

**根因（功能设计遗漏）**：桌面 `src/renderer/src/components/PermissionSheet.tsx` 的 `QuestionCard.onNote` 里有一段**就地硬编码的引擎白名单**（`engine === 'kimi' | 'claude' | 'codex' | 'opencode' | 'omp'`），命中才走原生通道（`sessionAnswerPermission` 带 `note`），否则走**有损降级**：取消当前提问 + 原文 `enqueueTo` 排进发送队列。dsh 接入时**漏项** → 用户的自定义回答被降级成「取消 + 下一回合另起一问」。而 `DshAdapter.answerQuestionStep` 其实**完整消费** `note`（作为 `custom` 回喂引擎，`DshAdapter.ts:1453-1454`）。漏项无人拦得住，正是因为**「引擎是否支持自由文本回答」这条语义此前没有建档**。

**落地细节**：

1. **新增能力面 `askUserFreeText`**（`src/shared/engineCapabilities.ts`）—— 与既有 `askUserForm` 面（问「引擎会不会向用户提问」）**正交**的第二问：「提问卡上用户不敲预设、直接输自由文本时，这条回答能不能原样喂回引擎」。同时新增第 4 种接缝 **`adapter-param`**（「必填方法的可选参数是否被真正消费」）—— 因为 `answerPermission(requestId, optionId?, note?)` 是 `EngineAdapter` 的**必填**方法（headless 的 agy 也有、是空实现），「方法存在性」对 `note` 这一参数毫无区分力。
2. **7 引擎逐格三态**：kimi / codex / opencode / omp / claude / dsh = `native`（各带可执行锚点）；antigravity = `unsupported`（`answerPermission(): void {}` 空体，不消费 `note`）。**note 独占答案**是六家统一语义（note 与 optionId 同时非空时一律以 note 为准、丢弃 optionId —— kimi `noteText ? other : …` / claude `noteText ?? …` / opencode `noteText ?? …` / omp `if (noteText) … else if` / codex `noteText ? [noteText] : …` / dsh `selected: noteText ? [] : …`），本面如实登记、不引入分叉。
3. **渲染层改查真源**：新增导出谓词 `engineSupportsAskUserFreeText(engine)`（判据 `state === 'native'`），`PermissionSheet.onNote` 删除硬编码白名单改调它 —— **再加引擎不会再漏**（漏填能力表是 typecheck 红，`Record<EngineId, …>` 编译期穷举）。
4. **门禁**：`test/engineCapabilityEmitParity.test.ts` 新增「参数型面 · 声明 ↔ 源码消费点对账」段（声明 native 的引擎源码里必须**真的读**了 `note`，unsupported 的必须没有；`stripComments` 先剥注释防「注释里抄一遍证据」的假绿通道），并加硬断言「`adapter-param` 面全集 == 已登记对账的那一个」（防将来新增面被静默漏核）；`test/conformance/capability.anchors.test.ts` 新增 6 条锚点（逐引擎断言**协议载荷**）+ 1 条「note 独占答案」锚点。
5. **顺带修同缺陷类第二例**：`OpencodeAdapter.answerForm` 的取消判据由 `optionId === undefined` 改为 `!noteText && optionId === undefined` —— 此前「用户只敲自由文本、不选任何选项」会被当成取消整单（DELETE），自由文本被静默丢弃。
6. **过时注释收口**：`src/shared/ipc.ts` 的 `AnswerPermissionRequest.note` 与 `src/main/engine/EngineAdapter.ts` 的 `answerPermission` 注释此前写「仅 kimi KAP 消费」—— 改为指向能力面 `askUserFreeText`。

**验证**：`test/conformance/capability.anchors.test.ts`（含 7 条新锚点）、`test/engineCapabilityEmitParity.test.ts`、`test/engineCapabilities.test.ts`、`test/engineCapability.rules.test.ts`、`src/renderer/src/components/PermissionSheet.askFreeText.test.tsx`（3 例，含「dsh 走原生通道且不进队列」与「agy 维持降级」）、`src/main/engine/opencode/OpencodeAdapter.test.ts` 全绿；`npm run typecheck:node` / `typecheck:web` 零错误。**防假绿**：把 `PermissionSheet` 改回硬编码白名单 → dsh 条精准转红；把 opencode 判据改回 → 新用例转红。

**待真机核验已收口（2026-10-04，真机实证后替换）**：上述 `value` 保留键猜测经 opencode v2.0.22 真机探针坐实**错误** —— `Form.Answer` 是 `Record<fields[].key, Value>`，保留键 `value` 会被服务端回 400 `Unknown form field: value`，选项与自由文本两条路**同时失效**。已按服务端字段 key 重组装并改为逐问出卡 + 收齐一次性提交，能力表 `evidence` 的 `unverified` 标注同步清除；详见本文档「追加」章节与 [04-14-opencode.md](04-14-opencode.md)。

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
