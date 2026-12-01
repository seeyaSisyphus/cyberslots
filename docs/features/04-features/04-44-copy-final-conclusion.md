# 4.44 AI 回答「只复制最终结论」按钮（2026-08-18）

- **背景与定位**：对话流每一回合末尾的统计行此前只有一个「复制回答」按钮（`copyAnswer`，图标 `Copy`，i18n `复制回答 / Copy answer`），点击会把该回合所有 `text` 段按两个换行（`\n\n`）拼成完整正文写入剪贴板。问题在用户真正想外带的常常是「Worked for 折叠区之外、最终显示出来的结论」——典型场景是模型先经过思考 → 一串工具调用（read / search / shell / edit） → 中间陈述「让我先看看 X」「刚才那段读取已完成」 → 再出最终结论。复制完整回答会把折叠区里那些中间陈述也一起带走，落到外部文档/笔记里又冗又散；用户想转贴到 Notion / Markdown 笔记、或者直接用结论去问下一个模型时，需要手动删除中间陈述、或者重新让模型总结——而结论本身就在界面上、只是没有一个入口能直接拿走。属「AI 回答复制只按完整正文规划、缺「只复制最终结论」入口」的功能设计补齐（不是 bug，是应用只暴露了一个粒度的复制行为，用户多出来的需求没有入口）。

- **行为**：
  - 回合统计行新增**第二个复制按钮**，仅在「该回合有最终结论」时显示（无结论时直接不渲染，与左侧「复制回答」按钮对齐——「没有可复制的东西就不出按钮」语义一致）。
  - 图标 `ClipboardCheck`（lucide），与「复制回答」按钮同样 10px 同高、同样 hover 背景、同样 tooltip（hover 显示 `只复制最终结论 / Copy final answer only`，点击成功后变绿 `Check` 图标 + `已复制 / Copied` 1.5s 后复原）。
  - 点击后只把**「Worked for 折叠区之外的最终可见结论」**写入剪贴板：
    - 与 `MessageList.foldFinishedTurns` 共用「代」语义（`turnId` 在引擎重启/切换后会重计，按 `turn_end` 拆分代）——同一回合被截断/续接两次时，新一代结论只包含新一代的最终正文，不会把上一代的中段混入；
    - 取同一代**最后一个过程块**（thinking 或非 `todo_*` 工具调用）**之后的全部非空、非 planDoc 文本段**，多段以两个换行（`\n\n`）拼接；
    - 无过程块时，该回合所有非空正文都是可见结论；
    - 没有可见结论时返回空串，按钮不渲染。
  - 原「复制回答」按钮行为保持不变：仍复制该回合**所有** `text` 段（含折叠区内的中间陈述与 planDoc 之外的所有正文），i18n 文案与点击反馈均不变——新旧两按钮语义对齐 VS Code / GitHub Copilot 的「Copy response / Copy final answer」双入口。

- **实现**：
  - **结论提取纯函数**（2026-12-01 起真源下沉到 `src/shared/turnFold.ts`，桌面原 `src/renderer/src/components/turnConclusion.ts` 改为同名纯 re-export 兼容既有引用，契约 202）：
    - `buildTurnConclusions(messages): Map<turn_end id, conclusionText>`：一次性扫描消息列表、构建代键 → 找出每个代最后一个过程块下标 → 收尾文本段拼接，按 `turn_end` 消息 id 出表；
    - `getTurnConclusion(messages, turnEnd)`：单条 turn_end 对应结论查询；
    - 过程块 = `kind === thinking` 或 `kind === tool_call` 且 `toolName` 不含 `todo`（与 `MessageList.foldFinishedTurns` 同口径，todo 工具不渲染所以不作为分界）；
    - 可见结论 = `kind === text` 且非 `planDoc` 且 `text.trim()` 非空；
    - 代键 = `turnId#generation`（`nextGen` 按 `turnId` 记账，每个 `turn_end` 之后 +1）；
    - **交付正文集合与折叠同源**（`analyzeTurnDeliveries` 的 `deliveryTextIds`）：除常规 trailing text 外，还包含「引擎原生 `stop` 已交付、随后被 `todo_reminder` 续跑」且中间无任何工具 / 交互 / 错误 / 系统 / planDoc 阻断的前置正文（见下方 2026-12-01 小节）。
  - **`MessageList`**：`useMemo(() => buildTurnConclusions(messages), [messages])` 一次性算出整轮结论，按 `turn_end.id` 传给对应 `MessageItem`：渲染层按 `it.msg.kind === turn_end ? (turnConclusions.get(it.msg.id) ?? 空串) : undefined` 传 `conclusionText`。汇总在父组件算、避免每个统计行各自重复扫描全表（O(n) → 摊销 O(1)）。
  - **`MessageItem`**：新增 `conclusionText?: string` 入参 → 透传到 `TurnStats`。`TurnStats` 接收 `conclusionText: string`，新增 `conclusionCopied` 状态与 `copyConclusion()` 处理函数（空结论早退），渲染时在「复制回答」按钮右侧按条件渲染第二个按钮（`conclusionText` 非空才挂 `<Tip>` 包裹的按钮，复用 §4.43 主题化 Tooltip）；`copyAnswer` 行为完全保持不变。
  - **i18n**：`src/renderer/src/i18n.ts` 中文 `copyConclusion: 只复制最终结论` / 英文 `copyConclusion: Copy final answer only`（与 `copyAnswer` 同款 `copied` 复用）。

- **设计权衡**：
  - **第二个按钮 vs 复用复制按钮加 menu** —— 后者把结论/全文复制做成下拉菜单需要 hover → 等延迟 → 点开 → 选，两个动作；用第二个常驻按钮一次到位，对照 VS Code GitHub Copilot Chat 的「Copy / Copy final answer」布局已是行业惯例。
  - **按钮条件渲染（无结论时不出）vs 始终渲染禁用态** —— 沿用「没有可复制的东西就不出按钮」语义，与「复制回答」在无文本段时静默早退（`if (!text) return;`）一致。
  - **`PlanDoc` 不进最终结论** —— `planDoc:true` 的文本段是「计划文档」独立卡片，与最终结论不是同一信息层级；折叠区内的 planDoc 已被既有折叠逻辑收入过程块，Worked for 之外的 planDoc 也不属于「最终显示出来的结论」。
  - **`todo_*` 不算过程分界** —— `todo` 类工具（`todowrite` / `todoread`）不渲染成卡片、其文本只是 PlanWidget 的内部数据流，按过程分界会切走真实结论。
  - **多段拼接用 `\n\n` 与 `copyAnswer` 同款** —— 用户用哪个按钮都拿到同一种「段落分明」的格式；不引入新分隔符规则。

- **验证**：
  - `npx vitest run src/renderer/src/components/turnConclusion.test.ts` 5/5 通过：只取最后一个过程块后的 trailing text / 无过程块时所有正文都是结论 / 过程块后无 trailing text 返回空 / `turnId` 重用按代隔离 / `todo` 工具不算分界且 planDoc/空正文被忽略。
  - `npm run typecheck` 双配置（node + web）通过。
  - `npm run build` 通过。
  - 全量 `npm test` 714 例中 713 通过；唯一失败 `src/main/engine/claude/resolveClaude.test.ts` 是既有用例（本机配置解析到 `minimax-m3[1m]` 与预期 `deepseek` 不同），与本改动无关。

- **边界**：
  - 同回合多个 trailing 文本段以 `\n\n` 拼接（与 `copyAnswer` 同格式），若用户在外部应用粘贴希望单段，可走原「复制回答」按钮后再编辑；或后续改为更精细的段落分隔规则。
  - 旧历史消息（无 `turn_end`）在持久化里仍带 `turn_end` 结构，纯由 `kind === turn_end` 触发，不受本改动影响。

## 2026-12-01 更新：交付正文单一真源与手机端同源收口

- **背景**：OMP 会话出现「完整方案被折进 `Worked for`、只复制最终结论只拿到末段补充」；同一回合内引擎原生 `stop` 已交付完整方案，随后被 `todo_reminder` 续跑补了一段。桌面端 `turnConclusion` 与折叠层各自算下标，手机端 `TurnStats` 又直接取 `turnTexts.at(-1)` —— 三处判据不一致（属功能设计遗漏 + 双端行为不一致收口，详见 [04-03-conversation.md](04-03-conversation.md) 顶部条目与契约 748）。
- **收口**：
  - `buildTurnConclusions` / `getTurnConclusion` 下沉 `@shared/turnFold`，与折叠共用 `analyzeTurnDeliveries` 产出的 `deliveryTextIds`；桌面 `turnConclusion.ts` 只保留 re-export，删除旧实现（契约 202）。
  - 桌面 `MessageList` 仍按 `[messages]` `useMemo` 一次算表，经 `conclusionText` 传给统计行；
  - 手机端 `StreamRenderContext` 新增可选 `turnConclusions`（`SessionPage` / `SideChatOverlay` 按 `[messages]` 注入），`TurnStats` 新增可选 `conclusionText`，`StreamItems` 将 `turnConclusions.get(turn_end.id)` 透传；不传时仍回退 `turnTexts` 末段（兼容旧调用与既有单测）。
  - 结论文本与折叠后的可见正文严格一致：命中纯净续跑后缀时，`完整方案 + 补充` 两段以 `\n\n` 拼接；缺 `continuedAfterStop` 字段的历史消息 100% 沿用旧位置算法。
- **验证**：任务分支终态定向 12 文件 / 495 例全绿（含 `turnConclusion.test.ts`、`TurnParts.turnStats.test.tsx`、`OmpAdapter.test.ts` 端到端双端结论）；契约 203 自检（禁用续跑支路 → 6 例转红后恢复）；`npm run typecheck` 四段 exit 0；按契约 417 **未跑全量**。**待用户实测**：双端点「只复制最终结论」，剪贴板应同时包含完整方案与后续补充。

## 相关
- §4.3 对话流——「复制回答」按钮（`MessageItem.tsx` 的 `TurnStats` 复制按钮）即本模块功能的前置与同款实现，新按钮与它平级并列；
- §4.37 页面过渡动画体系——Tip 组件（§4.43）条件渲染的两个复制按钮 tooltip 同走 `Tip` 而非原生 `title=`；
- §4.43 主题化自定义 Tooltip——本按钮的 hover 提示走 `Tip` 组件，与全应用 100+ 处 tooltip 统一主题色板与避边策略。

> [← 返回总览](../index.md)
