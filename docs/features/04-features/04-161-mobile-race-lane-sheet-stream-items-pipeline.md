# 4.161 移动端赛马执行过程抽屉与主对话统一流渲染管线 · StreamItems 公共出口抽象 · 思考折叠与活动窗同构 · 抽屉内审批直通横幅

> 对应更新：2026-09-12 追加 · 归属模块：移动端 / 大模型赛马 / 消息流渲染 · 涉及端：移动端 PWA / 手机浏览器 · 模块编号：§4.161

---

## 一、背景与用户痛点

在 CyberSlots（赛博老虎机）移动端多模型赛马（§4.20 / §4.144）的使用过程中，用户在赛马详情页（`RacePage.tsx`）点击选手泳道（A/B/C）、裁判或 Builder 阶段卡片查看「执行过程 / 实时输出」时，反馈了多处严重的使用断层与体验瑕疵：

1. **执行过程被粗暴拍平成单行纯文字，丢失桌面端专业技术质感**：
   - 早期移动端赛马泳道仅仅是将后端返回的消息流通过 `messageLine` 简单映射为单行图文列表（`user` 显示 `↑`、`text` 显示 `🤖`、`thinking` 显示 `💭`、`tool_call` 显示 `⚡`、`turn_end` 显示 `✓`）；
   - 模型的思考过程（Thinking）被作为纯文本直接暴露，工具调用的入参、路径和输出全被挤在一条裸文字行中；
   - 缺乏桌面端 `RaceLane`（§4.20）直接复用 `MessageList` 渲染管线的技术质感，没有活动窗（`ActivityGroup`）、独立工具卡（`ToolStandalone` / `EditCard`）、思考折叠块（`ThinkingBlock`）与 Markdown 富文本气泡（`MessageBubble`）。
2. **缺乏回合折叠（Worked for Xs），多轮次执行过程信息泛滥刷屏**：
   - 当选手模型进行多轮工具循环或复杂代码探索时，已结束回合的思考原文、搜索与读写文件等过程性细节全量平铺展开；
   - 用户无法直接抓住该回合最终产出的核心结论，在小屏幕窄视口下需要大量滑动，阅读与决策效率极低。
3. **赛马角色会话不入侧栏，角色遭遇权限审批或提问时发生死锁卡死**：
   - 赛马角色会话（`meta.raceId` 存在）为保持侧栏清爽，被设计为不进入主侧栏列表（隔离开发）；
   - 当某个选手或 Builder 在执行过程中触发敏感操作需要用户权限审批（`permission`），或主动向用户提问（`ask_user`）时，手机端用户无法从侧栏进入该会话；
   - 泳道 Sheet 内缺乏审批应答入口，导致选手或执行者在后台永久挂起等待（桌面端曾发生泳道审批卡死 25 分钟的重大事故），赛马流水线停滞不前。
4. **代码架构割裂，两端消息流演进不同步**：
   - `RacePage.tsx` 页面本体直接内联了 150+ 行轮询、加载态、错误重试、滚动追踪与贴底钉住的状态机逻辑，代码臃肿；
   - `SessionPage.tsx` 主对话流内部又将 `buildRenderItems` 与 `renderItemNode` 私有化实现，导致主对话流样式更新（如思考折叠流光、工具摘要、富文本表格）无法自动同步至赛马执行过程，两端维护成本倍增。

---

## 二、核心架构与分层落地

针对上述功能设计遗漏与架构割裂，本轮重构从 `SessionPage` 中抽取了通用的消息流渲染出口 `StreamItems`，并构建了全新的独立抽屉组件 `RaceLaneSheet`，实现赛马执行过程与主对话 100% 同构渲染，同时补齐了抽屉内审批直通横幅与回到底部悬浮组件。

```
┌──────────────────────────────────────────────────────────────┐
│                  RemoteMessage[] (消息原始流)                  │
└──────────────────────────────┬───────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────┐
│  buildRenderItems(messages, { hideTurnStats: true/false })   │
│  - buildStream(messages)      -> explore/shell 归组 + 紧邻思考回拉│
│  - foldFinishedTurns(...)     -> 已结束回合折叠为 WorkedForRow  │
│  - hideTurnStats 门控         -> 泳道模式过滤 turn_end 统计行   │
└──────────────────────────────┬───────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────┐
│                  RenderItemNode / StreamItemNode             │
│  - it.type === 'worked'       -> WorkedForRow (耗时 + 过程子流)│
│  - it.type === 'tools'        -> ActivityGroup (活动窗)      │
│  - msg.kind === 'thinking'    -> ThinkingBlock (思考过程)    │
│  - msg.kind === 'tool_call'   -> ToolStandalone (独立工具卡)  │
│  - msg.kind === 'turn_end'    -> TurnStats (统计行，主对话独享)│
│  - msg.kind === 'permission'  -> PermissionWaitRow (审批行)  │
│  - msg.kind === 'ask_user'    -> QuestionRecordCard (提问卡) │
│  - 其它 (user / text)         -> MessageBubble (Markdown 气泡)│
└──────────────────────────────┬───────────────────────────────┘
                               │
            ┌──────────────────┴──────────────────┐
            ▼                                     ▼
┌───────────────────────┐             ┌───────────────────────┐
│     SessionPage       │             │     RaceLaneSheet     │
│   (主对话，全量交互)     │             │ (赛马泳道抽屉，无缝复用)   │
└───────────────────────┘             └───────────────────────┘
```

### 1. StreamItems 通用流渲染出口抽象（`mobile/src/components/StreamItems.tsx`）

- **消息流结构化转换 `buildRenderItems`**：
  - 接收原始 `RemoteMessage[]`，调用 `buildStream` 将连续的读取/检索/拉取（`read/search/fetch`）合并为 `explore` 活动组，将命令执行（`execute`）归为 `shell` 组，并将紧随其后的思考块回拉挂至组头；
  - 调用 `foldFinishedTurns` 计算回合折叠边界，已结束回合的过程块收拢为 `Worked for Xm Xs`，最后一段连续正文（`trailing text`）常驻外露；
  - 增加 `{ hideTurnStats?: boolean }` 选项：赛马泳道抽屉内传入 `hideTurnStats: true`，在折叠计算完成后精准过滤掉 `turn_end` 统计行，保持回合折叠边界有效的同时，避免泳道内出现冗余的 token 统计卡（赛马 token 已在抽屉头部统一聚合）。
- **节点分发 `StreamItemNode` 与 `RenderItemNode`**：
  - `RenderItemNode`：顶层分发，若为 `worked` 折叠项，则调用 `WorkedForRow` 渲染耗时折叠行，展开后的子流项递归调用 `StreamItemNode`；非折叠项直接透传；
  - `StreamItemNode`：全面覆盖 `ActivityGroup`（活动窗）、`ThinkingBlock`（单行流光/可展开思考）、`ToolStandalone`（独立工具卡/EditCard）、`TurnStats`（用量统计行）、`PermissionWaitRow`（审批等待行）、`QuestionRecordCard`（向用户提问卡）以及 `MessageBubble`（支持代码高亮与表格的 Markdown 气泡）。
- **解耦上下文 `StreamRenderContext`**：
  - 声明 `StreamRenderContext` 接口，解耦会话引擎、模型 ID、结论正文映射表（`turnTexts`）、Toast 提示（`onToast`）、审批回调（`onOpenApproval`）、复制提问、撤回动作等；
  - 缺省时各组件平滑退化为只读态（例如未注入 `onOpenApproval` 时审批行只展示状态不可点击，未注入撤回回调时不展示回退图标）。
- **`SessionPage.tsx` 无缝对齐**：
  - `SessionPage` 改为直接调用 `buildRenderItems(shown)` 与 `<RenderItemNode it={it} ctx={streamCtx} />`；
  - 彻底移除了原页面中近百行重复的 `renderItem`、`renderItemNode` 与 `renderItemKey` 冗余模板，确保主对话与赛马泳道未来演进单点同步。

### 2. 独立抽屉组件 RaceLaneSheet（`mobile/src/components/RaceLaneSheet.tsx`）

- **轻量解耦与页面瘦身**：
  - 将原本堆叠在 `RacePage.tsx` 中的 150+ 行状态机与 JSX 整体抽出至 `mobile/src/components/RaceLaneSheet.tsx`；
  - `RacePage.tsx` 仅需保留一行 `<RaceLaneSheet raceId={raceId} race={race} role={laneRole} onClose={() => setLaneRole(null)} />`，大幅降低页面复杂度。
- **近实时增量轮询与链路容错**：
  - 抽屉打开期间建立 2s 周期轮询，调用 `loadRaceMessages(raceId, role)` 增量刷新该角色的消息 tail 窗口，抽屉关闭即刻清除定时器；
  - 首次加载失败时展示可重试错误态（展示 `raceLaneLoadFailed` 文案与 `raceRetry` 按钮），杜绝早期将网络错误误报为「等待输出」；
  - 后续轮询若遇瞬时网络抖动，状态机**坚决保留已拉取的消息缓存**，避免近实时链路的抖动把用户正在阅读的执行过程闪清。
- **头部综合信息区（角色 · 引擎 · 状态 · Token）**：
  - 顶部左侧展示带背景框的引擎官方图标（`EngineIcon`）或角色首字角标；
  - 标题呈现「角色名 · 实时输出」（`racePageLaneMessages`），右侧紧跟 12px 品牌星芒（`BrandSpinner`，进行态专属）；
  - 副标题展示「引擎 · 模型 · 思考档位」等配置元数据；
  - 次行左侧展示 7px 状态点（`mobileMemberDotStyle`）与状态文字（进行中/已完成/已停止/等待中），右侧展示累计消耗 `1,234 ↑ · ↓ 567`（`inputTokens` / `outputTokens`）。
- **离场动画内容保持（`lastRoleRef`）**：
  - 抽屉关闭时，父级 `RacePage` 会立即将 `laneRole` 置为 `null`；为了避免抽屉在向下滑出的离场动画期间因角色清空而产生标题与正文闪白，组件内部使用 `lastRoleRef` 记录最后一份有效的角色与消息数据，动画全程平滑稳定。
- **状态分流占位**：
  - 首次加载中：展示 44px `BrandHero` + 「正在加载…」；
  - 进行中等待输出：展示 48px `BrandHero` + 「等待输出…」（`raceWaitingOutput`）；
  - 加载失败：展示加载失败与重试按钮；
  - 无输出且未在运行：展示「（无输出）」（`raceNoOutput`）。

### 3. 角色会话审批直通横幅与嵌套抽屉（`RaceLaneSheet.tsx`）

- **痛点根治**：赛马角色会话不入侧栏，当角色遇到写文件审批或指令确认时，若只能等外部发现就会造成死锁。
- **在途审批实时探测**：
  - 抽屉内部订阅 `useRemoteStore` 的 `approvals` 列表，实时匹配 `a.sessionId === sessionId` 的审批请求；
- **琥珀色显性化横幅**：
  - 一旦存在待审批条目，消息流正文顶部立即浮现琥珀色警示横幅（包含 `CircleAlert` 图标、请求标题与「去审批 ›」引导）；
- **嵌套审批抽屉应答**：
  - 点击横幅唤起嵌套的 `Sheet`（若为技术方案评审则自适应为 85vh 贴底全宽 `planDock`），内嵌 `ApprovalCard`；
  - 用户可在抽屉内直接批准或拒绝；后端处理完成后通过 `approval.resolved` 推送移除待办，该横幅在手机端即刻自动收起，赛马流程顺畅接续。

### 4. 流式贴底跟随、上划解锁与通用阅读视口 StreamPane 抽取（`mobile/src/components/StreamPane.tsx`，2026-09-17 架构升级，详见 §4.242）

- **流式贴底与智能解锁**：
  - 依赖 `pinRef.current` 跟踪视口位置：初始及切角色时自动钉底（`pinRef.current = true`）；
  - 当新消息或 token 流式推入时，若处于贴底状态，自动随 `scrollHeight` 贴底跟随；
  - 用户手动上划浏览历史，只要距底大于 48px（`scrollHeight - scrollTop - clientHeight >= 48`），立即解锁贴底（`pinRef.current = false`），杜绝流式推流将用户视口强行拽回底部。
- **公共组件 `BackToBottom` 抽象**：
  - 将会话页与赛马抽屉共用的「回到底部」悬浮圆钮抽象为 `mobile/src/components/BackToBottom.tsx`；
  - 解决 CSS 动画冲突：外层 `span` 负责视口水平居中绝对定位（`-translate-x-1/2`），内层 `button` 承担 `useEnterLeave`（150ms）驱动的 `pop-in` / `pop-out` 缩放进出场动画；避免了在同一 DOM 节点上叠用 transform 导致的按钮横向跳位。
- **通用只读阅读容器 `StreamPane` 抽象（2026-09-17）**：
  - 随后将上述流式贴底算法、上划解锁监听、回到底部悬浮胶囊与列表节点映射整体收拢至 `mobile/src/components/StreamPane.tsx`；
  - 赛马泳道（`RaceLaneSheet`）与子代理转录（`SubagentTranscript`）全面共享 `StreamPane`，净除泳道组件 50+ 行内部滚动管理代码，双端只读对话流阅读体验与触控手势达成 100% 同构。
### 5. 角色名与状态指示视觉语言收口（`RaceStatusPill.tsx` / `i18n`）

- **导出 `MOBILE_ROLE_KEYS` 与 `mobileMemberDotStyle`**：
  - 将角色名 i18n 映射表收口为公共常量 `MOBILE_ROLE_KEYS`，在 `RaceStatusPill`、`RacePage` 与 `RaceLaneSheet` 之间共用；
  - 将 7px 成员状态圆点样式抽取为纯函数 `mobileMemberDotStyle(status)`（`running` 绿色呼吸脉冲 / `finished` 品牌金 / `stopped` 琥珀色 / `waiting` 弱中性墨），确保全流程视觉语言高度一致。
- **i18n 文案补齐**：
  - 中英文字典补齐 `raceWaitingOutput`（等待输出… / Waiting for output...）与 `raceNoOutput`（（无输出） / (no output)）。

---

## 三、研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】中沉淀第 95 条硬性契约：

> 95. **移动端赛马执行过程抽屉与主对话统一流渲染管线契约（强制）**：赛马角色执行过程抽屉（`RaceLaneSheet`）与主对话（`SessionPage`）必须全量共享同一条流渲染出口（`StreamItems`：`buildRenderItems` / `StreamItemNode` / `RenderItemNode`）；严禁在泳道抽屉中将 `thinking`、`tool_call`、`text` 拍平成裸文字单行；已结束回合过程块必须统一折叠收起为 `Worked for Xs`（思考原文不裸露），进行中回合保持活动窗与思考块动态展开；赛马泳道通过 `{ hideTurnStats: true }` 过滤掉各回合 token 统计行（由抽屉头部统一展示累计 token，保持折叠边界有效）；抽屉内必须集成流式贴底跟随、上划解锁、回到底部悬浮钮（`BackToBottom`）以及角色审批直通横幅（解决角色会话不入侧栏导致审批卡死问题），离场动画期间通过 `lastRoleRef` 锁定最后一份渲染上下文杜绝闪空白屏。

---

## 四、自动化测试与验证

针对本次重构构建了严密的自动化单测与全量回归保障：

1. **赛马执行过程抽屉专项单测（`mobile/src/components/RaceLaneSheet.test.tsx`）**：
   - **已结束回合折叠**：断言历史回合正确折叠为 `Worked for Xs`，思考原文不裸露在外面，工具卡收拢进手风琴；
   - **进行中回合活动窗**：断言流式进行态正常展示 `ActivityGroup`、`Running` 标签与实时思考行，且支持用户手动点按展开思考原文；
   - **`hideTurnStats` 过滤验证**：验证 `buildRenderItems` 传入 `{ hideTurnStats: true }` 时，正确过滤掉 `turn_end` 统计行，同时完整保留回合折叠的边界结构；
   - **审批直通与嵌套卡片**：模拟角色会话在途审批，断言顶部琥珀色审批横幅正常露出，点击触发嵌套 `ApprovalCard`；
   - **空态与回到底部**：覆盖首屏加载中、等待输出、加载失败可重试，以及页面上划后露出 `BackToBottom` 悬浮钮并能正确触发钉底回程。
2. **全量回归验证**：
   - `RacePage.test.tsx` 与 `RaceStatusPill.render.test.tsx` 适配通过；
   - 移动端 106 个测试文件、455 项自动化单元测试全部通过（PASS）；
   - 工程 `npm run typecheck` 双配置（node + web）类型检查与 `scripts/hooks-guard.mjs` 零错误通过。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
