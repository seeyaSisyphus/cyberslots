# 4.242 全引擎子代理真实派发任务书（taskPrompt）捕获与双端任务卡及转录流首条保真体系 · 抽取 StreamPane · 契约 189

## 1. 业务背景与用户痛点

在 CyberSlots 多引擎协同生态中，复杂任务分发（如并行搜索、跨文件审计、批量执行与专业审查）高度依赖子代理（Subagent）能力（涵盖 Claude Code 的 Task/Agent 工具、OMP 的单发 task 与批量 fanout、OpenCode 的 task 工具、Kimi ACP 的 task 与 Kimi KAP 的 `agent_call`）。此前系统逐步打通了子代理执行过程的转录流下发与双端卡片折叠机制（详见 §4.150 与 §4.218），但在真实任务全周期观察中，暴露出了一系列严重影响可审计性、可解释性与阅读体验的设计遗漏：

1. **真实任务书信息蒸发，用户缺乏审计依据**：
   子代理在被主代理派发时，线网协议（Wire）上携带着完整的任务指令书（通常长达几百至数千字，包含目标、边界、交付格式与上下文要求）。此前各引擎适配层仅提取了参数中的简略标题（`title`/`description`，如「审计一下模块」或 `task_123`），而忽略了派发参数本身。当任务卡展开时，用户只能看到执行结果或简略标题，无法回溯「当时到底给这个子代理派发了什么详尽任务书」，导致子代理执行过程成为黑盒；
2. **移动端转录抽屉终态折叠吞噬派发任务**：
   在移动端查看子代理过程流大抽屉（`SubagentTranscript`）时，转录条目被还原为消息流后经过 `foldFinishedTurns` 会自动折叠收拢为紧凑的 `Worked for Xs`。由于没有将派发任务书作为独立的首条消息注入，用户在任务完成后点开抽屉，首屏直接就是折叠态的工具摘要，原始派发的任务书被完全吞噬不可见；
3. **只读消息流阅读区重复手写，触控交互细节参差**：
   移动端在赛马泳道执行过程抽屉（`RaceLaneSheet`）与子代理转录大抽屉（`SubagentTranscript`）中，各自手写了流式贴底跟随、上划解锁、BackToBottom 悬浮胶囊和渲染项映射逻辑，两处存在 200+ 行重复代码，且在触控滚动阈值、软键盘避让与空态呈现细节上存在细微漂移；
4. **移动端 Claude 自定义角色初始化盲区**：
   移动端设置页（`SettingsPage.tsx`）在 Claude 引擎未配置任何角色时，仅展示空态，无法像桌面端一样一键「恢复出厂模板」（`restoreClaudeSubagentPresets`），导致移动端无法便捷初始化预设角色；
5. **总控台看板空对话误入已完成泳道**：
   此前总控台看板分桶逻辑中，非 running 的会话被无脑归入默认的 done 桶，导致没有任何完成记录且未跑过任务的纯空对话（`starting` / `idle` / `closed`）被错误排进「已完成」看板泳道，产生大量空白卡片噪声。

---

## 2. 根因分析与判据结论

- **黄金判据归类**：**功能设计遗漏与状态机生命周期收口**。
- **根因判定分析**：
  子代理架构在从「仅展示状态」演进到「支持大窗转录」的过程中，系统设计时整体漏掉了对**派发入参（任务书）作为一等公民数据的结构化采集与持久化设计**：
  - 遗漏了统一的任务书清洗与全文捕获基建，适配层缺乏标准出口；
  - 遗漏了转录流首条 `user` 角色消息的注入契约，放任终态折叠算法将其与工具行一并吞噬；
  - 遗漏了移动端只读消息流统一视口的组件抽象，导致赛马与子代理两套逻辑割裂；
  - 遗漏了移动端 Claude 出厂模板一键恢复机制；
  - 遗漏了总控台看板空对话的守卫门禁，将「未运行」粗暴等同于「已完成」。

---

## 3. 全链路落地细节与架构设计

### 3.1 跨端任务书统一捕获模型与清洗基建（`@shared/subagentTranscript`）

在共享核心层抽象单一权威任务书捕获纯函数 `captureTaskPrompt`，并在数据模型中正式确立任务书字段标准：

1. **容量：全文不计大小（2026-09-23 去截断后的最终口径）**：
   本项最初定格 8KB 上限（`TASK_PROMPT_MAX = 8192`，理由「足以容纳最详尽的任务书，同时杜绝超大 Prompt 吹大 IPC 与落盘」），随后按真实用例（竞赛类流程的定稿任务书把「用户原话 + 两份选手方案」整段带上，单条逼近 10KB）放宽到 64KB —— **最终按用户裁定「把截断机制整体去掉」把该上限连同常量一并删除**：任务书由派发方（模型 / 技能模板）拼装，长度不受本应用控制，而它是下游 AI 的行动依据，截断即无据可依。现为**全文不计大小**。
2. **清洗纯函数（`captureTaskPrompt`，现实现）**：
   ```ts
   export interface CapturedTaskPrompt {
     taskPrompt: string;
     taskPromptTruncated: boolean;
   }

   export function captureTaskPrompt(value: unknown): CapturedTaskPrompt | undefined {
     if (typeof value !== 'string') return undefined;
     const text = value.trim();
     if (!text) return undefined;
     return { taskPrompt: text, taskPromptTruncated: false };
   }
   ```
   `taskPromptTruncated` 字段**保留但语义收窄**：恒为 `false`（本应用不再截断）；`true` 现只可能来自**引擎侧 preview 兜底**（如 codex `thread/started.preview` 这种引擎自己给的摘要），消费端据此提示「已截断」的通道不变。
3. **数据模型扩展（`ToolCallContent` & `RemoteMessage`）**：
   在 `src/shared/types.ts` 的 `ToolCallContent` 与 `mobile/src/rpc/protocol.ts` / `src/shared/remote.ts` 中显式扩展 `taskPrompt` 与 `taskPromptTruncated` 字段，确保数据在引擎适配层、主进程持久化、渲染层以及移动端全链路保真流转。

### 3.2 五大引擎适配层精准挂接真实派发任务书

全量覆盖各引擎底层的真实派发入参（Wire Prompt），确保无论何种引擎、单发或批量，任务卡均携带真实的原始指令：

1. **ClaudeAdapter（`src/main/engine/claude/ClaudeAdapter.ts`）**：
   在 `toolInputContent` 处理中，识别 `isSubagentTool(name)`（Task / Agent 工具）：
   - 从派发入参 `input.prompt` 提取真实任务书（标题只取 `input.description`，prompt 才是完整任务书）；
   - 严格限定在主任务卡自身入参上捕获，子代理内部调用的普通工具走独立分支，绝不把父任务书错误复制到子调用上；
2. **OmpAdapter（`src/main/engine/omp/OmpAdapter.ts`）**：
   - **单发 task**：从 `rawInput.task` 提取任务书（ACP 协议仅首帧带 rawInput，后续 update 缺字段时不覆盖，渲染层浅合并保活）；
   - **批量并行 fanout**：在拆解为各子槽位成员卡时，逐槽位提取 `tasks[i].task` 挂入对应的各成员卡，每张成员卡只带自己那一份指令，绝不把整批 tasks 文本混杂；
3. **OpencodeAdapter（`src/main/engine/opencode/OpencodeAdapter.ts`）**：
   - 从 `input.prompt` 提取任务书，回执卡与前台执行卡保持同口径捕获；
4. **KimiAdapter & KimiKapAdapter（`src/main/engine/kimi/`）**：
   - Kimi ACP 协议从 `rawInput.prompt` 提取；
   - Kimi KAP 协议从 `agent_call` 的 `display.prompt` 提取，精准落在归并后的父工具卡上。

### 3.3 移动端任务卡展开状态机与转录流首条注入

1. **任务卡展开状态机放行（`mobile/src/components/TurnParts.tsx`）**：
   - 任务卡展开与查看大窗门禁扩展：当持有 `taskPrompt` 时（`taskView?.taskPrompt`），即便尚未收到执行事件或转录，依然允许点击进入大抽屉查看原始派发任务；
   - 打开抽屉时前置调用 `document.activeElement?.blur()` 立即收起软键盘，确保抽屉完整占据视口；
2. **首条消息注入防终态折叠吞噬（`mobile/src/components/SubagentTranscript.tsx`）**：
   - `buildMobileTranscriptItems` 将 `taskPrompt` 作为首条 `user` 角色消息（`id: 'st-prompt'`，时间戳取首条转录或 0）前置并入消息列表：
   - 经过 `buildStream` 与 `foldFinishedTurns` 归约时，该条任务书作为合法的 User Prompt 独立居于顶层，而子代理的执行过程（assistant 回合）自然折叠为 `Worked for Xs`；
   - 彻底根除了「任务终态点开大抽屉只有折叠块、看不到派发任务」的认知倒错；
3. **双语国际化提示（`mobile/src/i18n/`）**：
   - 补齐 `subagentPromptMissing`（中文「未记录派发任务」/ 英文「Dispatch task was not recorded」）与 `subagentPromptTruncated`（中文「派发任务内容已截断」/ 英文「Dispatch task content was truncated」）。

### 3.3b 桌面端任务书提问气泡化补齐（2026-09-28 实施 / 2026-10-02 文档收口）

契约 189 原文即为**双端**要求（「双端子代理转录大抽屉（`SubagentTranscript`）必须将 `taskPrompt` 作为首条 `user` 角色消息前置注入」），但首版只有移动端落到了字面形态；桌面端用 `before` 插槽 + `SubagentSection` 标签段等价承载（未被终态折叠吞噬，但形态与移动端割裂）。本项把桌面端补齐到与移动端同构（详细实现见 [04-218 §13](04-218-subagent-execution-process-transcript-and-zoom.md)）：

- **共享层**：`SUBAGENT_PROMPT_ID = 'st-prompt'` 下沉 `@shared/subagentTranscript` 作双端唯一真源；`TranscriptMessage` 增加 `'user'`，`buildTranscriptMessages` 返回类型收窄为 `TranscriptEntryMessage`（本体永不产 user，防移动端 `toRemote` else 分支静默误构工具卡）；
- **桌面端**：`buildTranscriptItems(entries, closed, taskPrompt?)` 注入首条 user 消息（先注入再判空）→ `TranscriptItem` 新增 user 分支 → 复用主对话 `UserBubble` 的 **`readOnly` 档**（hooks 无条件调用、无回退入口、复制走纯文本）；气泡恒定置顶、不参与尾部窗口，截断提示挂气泡上方；
- **首屏置顶**：`useStickToBottom` 新增 `initialPosition: 'top'` 档（默认 `'bottom'`，其余调用方零变化），有任务书时桌面转录取 top —— 复位到顶部且不进入贴底跟随，用户滚回真实底缘后恢复跟随（与移动端 `StreamPane` 同语义）；
- **卡壳条件放宽**：`TaskCard` 的 `hasDetail` / 过程区 / 放大钮 / 模态从「有转录」放宽为「有转录**或**有任务书」，顺带修掉「只有任务书、summary 与任务书同文且无转录」时任务书一个字不显示的现状缺陷；
- **有意为之的语义变化**：任务书由 markdown 段变纯文本气泡（行内代码/文件胶囊不再产生，与移动端一致）；超长任务书由「>4000 字默认不挂 DOM」变「CSS 限高 + 全文在 DOM」（与移动端主气泡同口径）。
### 3.4 移动端只读消息流阅读区组件抽象（`StreamPane.tsx`）

将此前在赛马泳道执行过程抽屉（`RaceLaneSheet.tsx`）与子代理转录大抽屉（`SubagentTranscript.tsx`）中各自重复实现的流式贴底与滚动管理抽取为独立的纯视觉容器 `StreamPane`（`mobile/src/components/StreamPane.tsx`）：

1. **统一流式贴底与上划解锁算法**：
   - 内部封装 `pinRef` 贴底状态与 `scrollKey` 切换自愈；
   - 严格维护用户上划解锁距离门禁（`scrollHeight - scrollTop - clientHeight > 48px` 解锁），滚动回底（`<= 48px`）自动恢复贴底；
2. **BackToBottom 悬浮组件与插槽集成**：
   - 统一集成 `<BackToBottom>` 快速回底按钮；
   - 提供 `before` 插槽（赛马泳道传入审批直通横幅）与 `empty` 插槽（子代理无转录时的空态占位）；
3. **消除冗余代码**：
   - `RaceLaneSheet.tsx` 净删 54 行，`SubagentTranscript.tsx` 净删 170 行，两处只读对话流阅读体验与触控手势达成 100% 像素级对齐。

4. **贴底跟随竞争收口（2026-09-26，功能设计遗漏收口）**：`StreamPane` 作为赛马泳道与子代理转录共用的唯一阅读区，其「流式贴底 + 上划解锁」在流式输出期有一个**必现竞争** —— 内容增高触发的重渲染会把视口钉回底部，抹掉用户刚滚出来的位置，随后到达的 `scroll` 事件读到被抹平后的贴底位置又把跟随「确认」保留（表现：上滑无效、越流越粘）。已落同一套三闸：**输入层立即打断**（`wheel`/触摸在滚动生效前置粘性打断，方向只看输入设备位移、不看会被钉底篡改的 `scrollTop`）+ **位置归属校验**（写底前比对 `lastWrittenRef`，纯位置事实、与事件投递时序无关）+ **复挂门禁**（打断后 `bottom=true` 不得单凭读数恢复）。清粘性打断用 48px 的 `near` 口径而非 12px 严格到缘 —— 后者会卡进「静默不跟随、按钮也不显示」且不产生 scroll 事件故**无法自愈**的死区。详见 [§4.264](04-264-desktop-scroll-follow-race-and-shared-hook.md) 与 AGENTS.md 契约 221。
### 3.5 移动端 Claude 自定义子代理「恢复出厂模板」补齐（`SettingsPage.tsx`）

在移动端设置页 `SubagentRolesSection` 中：
- 当引擎为 `claude` 且尚未配置任何自定义角色时，放行渲染空态提示卡；
- 展示说明文案 `subagentEmpty`（「尚未配置自定义角色。恢复出厂模板后，可分别选择各角色使用的模型。」）；
- 右侧配置「恢复默认模板」按钮，点击调用 `restoreClaudeSubagentPresets` 恢复出厂 4 角色模板，并同步到主进程配置中，补齐移动端初始化配置闭环。

### 3.6 总控台空对话不入任何泳道与完成态判定收口（`MissionControl.tsx`）

重构总控台会话分桶函数 `partitionBoardSessions`：
- 此前逻辑：`if (running) running.push(s); else done.push(s);` 将一切非 running 会话无脑推入 done 桶；
- 现行逻辑：
  - 只有真实在跑（`s.status === 'running'`）或存在投递在途（`sending[s.id] || dispatching[s.id]`）的会话才进入 `running` 泳道；
  - 只有真正具备完成时间戳记录（`s.completedAt != null`）的会话才进入 `done` 泳道；
  - 纯冷启动中、空闲或已关闭且未产生任何完成记录的空对话（`starting` / `idle` / `closed` 且无消息）不属于任务看板的任何泳道，彻底根除总控台充满空白卡片的视觉污染。

---

## 4. 研发与设计契约强制固化（`AGENTS.md`）

本项全引擎任务书保真与只读对话流架构规范已正式写入根目录 `AGENTS.md`，作为后续子代理与多流视图的设计契约：

> **189. 子代理真实派发任务书（taskPrompt）捕获与双端任务卡及转录首条保真契约（强制）**：
> 子代理任务书（引擎线网上的真实派发入参 `input.prompt` / `task`）必须由适配层统一经 `@shared/subagentTranscript` 的 `captureTaskPrompt`（**全文不计大小**，`taskPromptTruncated` 恒 `false`；`true` 只可能来自引擎侧 preview 兜底）作为 `taskPrompt` 结构化捕获并随工具内容（`ToolCallContent`）持久化与投影下发，严禁仅将标题/description（如简略任务名）充当任务书，批量拆卡严禁将父卡整批 tasks 混杂复制到各成员卡；双端子代理转录大抽屉（`SubagentTranscript`）必须将 `taskPrompt` 作为首条 `user` 角色消息（`id: 'st-prompt'`）前置注入，确保在终态收尾折叠（`Worked for Xs`）后派发任务书依然完整保真可见，绝不被终态折叠吞噬；赛马与子代理等只读消息流视图统一收归 `StreamPane` 通用组件承载流式贴底、上划解锁与回到底部交互。

---

## 5. 自动化测试与全量回归保障

### 5.1 核心测试用例

1. **`src/shared/subagentTranscript.test.ts`**：
   - 验证 `captureTaskPrompt` 对非 string、空串安全回退 `undefined`；
   - 验证 $\le 8\text{KB}$ 原样保留且 `taskPromptTruncated: false`；
   - 验证**不计大小全文产出**：>200KB 任务书（含旧上限 64KB 处）一字不丢、`taskPromptTruncated` 恒 `false`（反向锚点用**字面量** `65536`，旧刀口复活即红）；
2. **五大引擎适配层专属回归测试**：
   - `ClaudeAdapter.subagentTranscript.test.ts`：断言 Task/Agent 派发入参捕获为任务书，子调用不污染；
   - `OmpAdapter.test.ts`：断言单发 task 与 fanout 逐槽位独立提取任务书；
   - `OpencodeAdapter.test.ts`：断言前台执行卡与后台回执卡均携带任务书；
   - `KimiAdapter.test.ts` & `KimiKapAdapter.test.ts`：断言 ACP prompt 与 KAP `display.prompt` 准确挂载；
3. **移动端组件与视图测试**：
   - `TurnParts.taskCard.test.tsx`：断言任务卡在仅有 `taskPrompt` 时即可激活可查看态，派发任务作为首条 user 在终态 Worked 折叠后不被吞噬；
   - `SettingsPage.engineDefaults.test.tsx`：断言 Claude 子代理预设恢复流转；
4. **总控台看板分桶测试**：
   - `MissionControl.runningOrder.test.ts`：参数化测试断言空对话在 starting/idle/closed 状态下均不进入任何泳道（2/2 PASS）。

### 5.2 全量验证结果

| 验证项 | 验证命令 | 结果 |
|---|---|---|
| 子代理转录与任务书纯函数单测 | `npx vitest run src/shared/subagentTranscript.test.ts` | **PASS (100%)** |
| 各引擎子代理任务书捕获测试 | `npx vitest run src/main/engine/claude/ClaudeAdapter.subagentTranscript.test.ts src/main/engine/omp/OmpAdapter.test.ts src/main/engine/opencode/OpencodeAdapter.test.ts src/main/engine/kimi/KimiAdapter.test.ts src/main/engine/kimi/KimiKapAdapter.test.ts` | **全量 PASS** |
| 移动端任务卡与设置单测 | `npx vitest run mobile/src/components/TurnParts.taskCard.test.tsx mobile/src/pages/SettingsPage.engineDefaults.test.tsx` | **全量 PASS** |
| 总控台分桶与看板测试 | `npx vitest run src/renderer/src/components/mission/MissionControl.runningOrder.test.ts` | **PASS (100%)** |
| 全仓类型检查 | `npm run typecheck` | **Node + Web 双配置 0 错误** |
| 移动端构建校验 | `npm run build:mobile` | **PWA 构建全绿成功** |
