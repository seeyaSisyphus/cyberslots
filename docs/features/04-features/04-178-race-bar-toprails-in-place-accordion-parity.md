# 4.178 双端赛马横条 TopRails 架构重塑与原地手风琴展开 · 告别悬浮浮层与底部抽屉 · 统一贴合输入框上卡 · 点击原地平滑展开态势

## 1. 业务背景与问题痛点

在 CyberSlots 的多引擎协同与竞技场景中，当用户在会话内发起赛马（Model Racing）后，需要在输入框区域实时感知赛马阶段推进、选手状态与活动摘要。

此前系统在实现赛马状态外露时，将其设计为一个独立的绝对定位悬浮药丸（桌面端 `RaceStatusPill` 与移动端 `MobileRaceStatusPill`，挂载在输入卡右上角 `bottom: calc(100% + 8px)`），点击后分别在桌面端通过 `createPortal` 弹出一个独立的 Popover 浮层（`.race-status-menu`），在移动端弹出一个全屏半遮罩的底部抽屉（`Sheet dock`）。这种设计暴露了严重的设计割裂与交互缺陷：

1. **与输入框上方标准行条体系（TopRails）割裂**：输入框上方已存在规范的 TopRails 叠层卡体系（等待发送队列 `QueuePanel`、任务待办 `PlanWidget`、文件改动 `ChangesBar`、目标 `GoalBar`），采用统一的内缩边距、背景与边框咬合设计。孤立悬浮的赛马胶囊横亘在输入框右上角，当同时存在 TopRails 行条与赛马时，两者在垂直与水平空间上发生重叠与遮挡，破坏了界面的一体化心智；
2. **弹窗遮挡与操作打断**：桌面端点击弹出的浮层覆盖了上方近 340px 的历史消息正文；移动端点击直接唤起底部抽屉与灰色遮罩，强行切断用户的上下文对照与输入框交互，且无法实现快速收合。

用户明确要求：「桌面和手机端的赛马pill，需要改成像goal，todolist一样的贴在输入框上面的横条，宽度比输入框小一点。点击就原地展开，而非现在的样式。你要重写这块的样式」。属「赛马状态外露机制脱离输入框 TopRails 规范体系、未规划原地手风琴展开」的功能设计遗漏与双端交互收口。

---

## 2. 核心设计与实现架构

```
┌────────────────────────────────────────────────────────┐
│                   历史消息流（MessageList）             │
└────────────────────────────────────────────────────────┘
          ┌────────────────────────────────────┐
          │  TopRails 叠层上卡（比输入框窄 24~32px）│
          │  ├─ 等待发送队列 (QueuePanel)       │
          │  ├─ 待办清单 (PlanWidget)          │
          │  ├─ 🏇 赛马状态条 (RaceStatusPill)  │ ◄── [新增嵌入 / 原地展开]
          │  │   ├─ 头部：Chevron + 🏇 + 阶段 + chips + 耗时
          │  │   └─ 原地展开：各选手引擎/状态/活动明细（Collapsible）
          │  ├─ 文件改动 (ChangesBar)          │
          │  └─ 目标管理 (GoalBar)             │
          └─▲──────────────────────────────────┘
            │ (-mb-px 紧贴咬合)
┌───────────▼────────────────────────────────────────────┐
│  输入框卡片（Composer / SessionPage Textarea）          │
│  [文本输入区...]                                       │
│  [引擎图标] [＋] ... [模型选择] [思考深度] [发送 ⬆]      │
└────────────────────────────────────────────────────────┘
```

### 2.1 桌面端 TopRails 统一叠层嵌入与绝对定位浮层清除

1. **TopRails 容器状态对齐**（`src/renderer/src/components/Composer.tsx`）：
   - 在 `TopRails` 容器可见性判定中引入 `hasRace = useRaceStore((s) => !!activeComposerRace(Object.values(s.races), sessionId))`；
   - 将 `<RaceStatusPill sessionId={sessionId} />` 正式嵌入到 `TopRails` 体系中（顺序：`等待发送 → 待办 → 赛马 → 变更 → Goal`）；
   - 从输入卡容器内彻底删除原本在右上角绝对定位挂载的 `<RaceStatusPill sessionId={sessionId} />`；
   - 宽度自然继承 `TopRails` 的 `mx-4`（左右各内缩 16px，较输入卡共缩进 32px），底边 `-mb-px` 与下方输入卡顶边平滑咬合。

2. **RaceStatusPill 原地手风琴展开重构**（`src/renderer/src/components/race/RaceStatusPill.tsx`）：
   - 彻底废除 `createPortal`、`useMenuAnimation` 以及 `.race-status-menu` 弹层；
   - 外层采用标准的 `border-b border-line bg-bg-panel` 行条结构；
   - 头部行（`px-3 py-1.5 text-[12px]`）提供：
     - `ChevronRight`（size 12，带 `rotate-90` 展开旋转动画）；
     - 赛马图标插槽（16px rounded 微卡片搭载 `RaceHorse size={11}`）；
     - 状态点（`.race-pit-dot`：运行态脉冲、待决策琥珀、错误红点）；
     - 标题（`t(titleKey)`：如「赛马 · 规划中」）与 Prompt 截断文本；
     - 成员微缩状态芯片（`memberRows.map`：展示各角色字首与状态色点）；
     - 阶段耗时（`elapsed`，mono 等宽数字）；
     - 右侧操作按钮（待决策/待定稿展示实色操作纽，普通态展示 13px `ArrowUpRight` 查看按钮）；
   - 展开区接入 `CollapsibleGroup`（纯 CSS `grid-template-rows 0fr↔1fr` 200ms 高度过渡），原地展开展示各角色列表：角色字母徽标、引擎图标（`EngineIcon`）、角色名、状态文本（进行中/已冲线/等待中）与最新活动摘要；点击任意行直达全屏赛程 HUD。

3. **过期样式清理**（`src/renderer/src/styles/index.css`）：
   - 清除废弃的 `.race-status-pill` 绝对定位规则、入场关键帧动画及 `.race-status-menu` 弹层规则。

---

### 2.2 移动端输入卡上方上卡重塑与原地手风琴展开

1. **移动端输入卡上方统一上卡容器**（`mobile/src/pages/SessionPage.tsx`）：
   - 彻底移除原输入框卡片内右上角绝对定位挂载的 `<MobileRaceStatusPill sessionId={sessionId} />`；
   - 重构输入卡上方区域为统一的上卡容器：在 `(queueVis.mounted || hasRace)` 时渲染 `mx-3 -mb-px overflow-hidden rounded-t-xl` 容器（左右各内缩 12px，底边 `-mb-px` 与输入框顶边咬合）；
   - 队列与赛马同在时，队列行底边挂载 `1px solid var(--line)` 自然分隔；仅有赛马或仅有队列时均呈现为纯净的圆角上卡。

2. **MobileRaceStatusPill 去抽屉与原地展开**（`mobile/src/components/RaceStatusPill.tsx`）：
   - 彻底移除 `Sheet` 抽屉组件与 `useBackIntercept` 拦截器；
   - 头部行对齐等待队列规格（`px-3 py-1.5 text-[11.5px]`），配备旋转 `ChevronRight`、🏇 图标、状态点、标题、Prompt 截断、耗时与右上角 `ArrowUpRight` 跳转按钮；
   - 原地展开区接入移动端 `.collapsible`（`grid-template-rows 0fr↔1fr` 过渡），内部呈现各角色明细（状态点、角色字、引擎图标、名称、状态与活动摘要）；
   - 点击角色或右上角按钮直接通过 `location.hash = 'race/' + race.id` 导航至移动端 `RacePage`；再次点击头部平滑收回。

3. **移动端过期样式清理**（`mobile/src/styles/index.css`）：
   - 清除 `.race-pill` 与 `@keyframes race-pill-in` 浮层动画，保留状态点呼吸动画 `race-pill-pulse`。

### 2.3 赛马展开行角色徽标精简与去同义复读（2026-10-27 收口）

在赛马展开行（`RaceStatusPill` / `MobileRaceStatusPill` 展开态）内，历史实现为每个成员行在最左侧渲染了 `h-5 w-5`（20px × 20px）的定宽短名徽标方块（`t(MOBILE_ROLE_SHORT_KEYS[role])` / `t(raceRoleShortKey(m.role))`）。该设计在执行（building）、审计（auditing）、裁判（judging）等单角色环节暴露出严重缺陷：
1. **字符挤压与垂直折行变形**：契约 273 规定短名在非选手角色走双字词（“执行” / “审计” / “裁判”），20px 宽度塞不下两个 10px 汉字，被容器强行断词换行成垂直上下挤压的「执 \n 行」，破坏移动端界面规整度并被误判为故障 tag；
2. **语义完全复读**：右侧紧接着已展示 `[引擎图标] + [角色全名（如“执行者”）] + [状态] + [实时活动]`。左侧再写“执行”，属于无意义同义复读（契约 356 同构）。

**收口方案**：
- 双端展开行彻底移除独立的短名方块容器，整行直接呈现为 `[引擎图标] [角色名] [状态文案] [实时活动]`；
- 移动端同时为 `finished`（已冲线 🏁）状态补齐 `var(--accent)` 色调；
- 折叠态右侧的多角色紧凑状态指示不受影响，宝贵的横向视口空间完整留给右侧实时 activity。

---

## 3. 改动代码文件清单

| 文件 | 变更类型 | 说明 |
| :--- | :--- | :--- |
| `src/renderer/src/components/race/RaceStatusPill.tsx` | 重构 | 重构为 TopRails 行条组件，引入 ChevronRight 与 CollapsibleGroup 原地手风琴展开，废除浮层 Portal |
| `src/renderer/src/components/Composer.tsx` | 修改 | `TopRails` 接入 `hasRace` 判定并嵌入 `RaceStatusPill`，移除输入卡内绝对定位挂载 |
| `src/renderer/src/styles/index.css` | 清理 | 删除 `.race-status-pill` 绝对定位与 `.race-status-menu` 弹层样式 |
| `mobile/src/components/RaceStatusPill.tsx` | 重构 | 重构为输入卡上方横条组件，引入 ChevronRight 与 `.collapsible` 原地展开，废除底部 `Sheet` 抽屉 |
| `mobile/src/pages/SessionPage.tsx` | 修改 | 输入卡上方构建统一上卡容器承载队列与赛马条，移除输入框内绝对定位药丸 |
| `mobile/src/styles/index.css` | 清理 | 删除 `.race-pill` 入场浮动动画，保留呼吸动效 |
| `mobile/src/components/RaceStatusPill.render.test.tsx` | 测试 | 增加展开行去冗余短名徽标断言，验证展示全名且无「者」「计」残片 |
| `src/renderer/src/components/race/RaceStatusPill.render.test.tsx` | 测试 | 增加桌面端展开行无独立短名方块断言 |


---

## 4. 验证结果

1. **单元测试回归**：
   - 运行 `npx vitest run src/renderer/src/components/race/RaceStatusPill.test.ts mobile/src/components/RaceStatusPill.test.ts`；
   - 桌面端 10 项测试全量 PASS（涵盖归属过滤、优先级判定、成员状态与活动抽取）；
   - 移动端 6 项测试全量 PASS（涵盖会话归属、色调标题映射与阶段角色集合）；
   - 双端共 16 项纯函数单测 100% 绿灯。

2. **静态类型与代码守卫检查**：
   - 运行 `npm run typecheck`（`tsc -p tsconfig.node.json` + `tsc -p tsconfig.web.json` + `scripts/hooks-guard.mjs`）：189 个文件扫描零错误通过；
   - 运行 `npx tsc --noEmit -p mobile/tsconfig.json`：移动端 TypeScript 编译零错误通过。

---

## 5. 移动端入口收口：单箭头 + 未完赛整行直达赛马页（2026-11-15 追加，契约 576）

**用户诉求**：实拍手机端输入卡上方赛马横条报「从 rail 进入赛马要精准点击那个箭头小图标，也太麻烦了，怎么设计」。

**判据：功能设计遗漏收口** —— 行尾曾**并排**三件东西：`[继续]`（打断态）+ `↗`（13px，20×20px 热区）+ `>`（`RailChevron`）。两个箭头视觉撞脸，且「进赛马页」这条**最高频**动作被塞进最小热区；而整条 300+px 宽的横条点击后只做「原地展开看各角色一行状态」，在待决策 / 需处理 / 打断态既解决不了问题、还得再点一次才能进赛马页。属「入口热区与高频需求倒置 + 双箭头并排」的设计遗漏。

**落地（用户裁决方案 A）**：

- **① 按状态分流（`mobile/src/components/RaceStatusPill.tsx`）** —— 新增 `canExpandInline = isDonePlan && !raceTerminalNeedsAttention(race) && !race.error`：
  - **未完赛**（进行中 / 待决策 / 待定稿 / 打断 / 报错 / 未交付终态）：**整行（含最右尾标）点按直达赛马页**，`RailRowButton` 与尾标按钮同源 `handleOpenRace`，`aria-expanded` 不再渲染；
  - **正常完赛且有最终方案**：保持整行原地展开产物清单（查看 / 引用），`canExpandInline` 为假时 `useEffect` 自动收起。
- **② 删除 `↗` 小图标，行尾只留唯一 `>`** —— 尾标槽由裸 `RailChevron` 改为 `<button tabIndex={-1} aria-hidden>`，`onClick` 与主行同源，彻底消除「双箭头并排 + 20px 死热区」；`ArrowUpRight` 导入移除。
- **③ 展开区底部补「打开赛马视图」通栏入口** —— 完赛态删掉主行 `↗` 后仍需明确入口进赛马页（看完整赛程 / 审计 / 各选手产物），故在产物清单下方渲染 `t('racePillOpen')` + `ChevronRight` 整行按钮；`RaceArtifactSheet` 挂载门从 `isDonePlan` 收到 `canExpandInline`，与展开区同口径。
- **④ 成员态势网格从「未完赛态展开区」移除** —— 该网格原由 `roles.map` + `EngineIcon` 渲染，仅服务于未完赛态原地展开；该态改为直达赛马页后成死代码，连同 `EngineIcon` 导入与 `roles` 变量一并删除（赛马页角色卡仍是权威展示面，契约 273 的短名/无残片约束不受影响）。

**行为口诀**：**「一个箭头一条命，未完赛整行进赛场；完赛原地看产物，底部再给全览门」**。

**验证**：定向 `npx vitest run mobile/src/components/RaceStatusPill.render.test.tsx mobile/src/components/RaceStatusPill.test.ts` → **2 文件 / 25 例全绿**（含新增「未完赛与需处理态整行/尾标直达赛马页且主行无 `↗`」「未交付终态整行直达」「完赛展开区底部打开赛马视图入口」三组断言，另含打断态「继续」只调 `race.resume` 不跳转的回归）；`test/conformance/rails.conformance.test.ts` 18/19（唯一红项指向桌面 `race/RaceStatusPill.tsx` 的并行会话在途改动）；`npx tsc --noEmit -p mobile/tsconfig.json` 在 `mobile/src` 与 `src/shared` 零错误。按契约 417 **未跑全量**。**待用户实测**：手机端进行中 / 打断 / 需处理的赛马横条整行点按直接进赛马页；完赛有最终方案的横条点按仍原地展开产物清单，底部「打开赛马视图」可进赛马页。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)

---

## 5. 移动端入口收口：单箭头 + 未完赛整行直达赛马页（2026-11-15 追加，契约 576）

**用户诉求**：实拍手机端输入卡上方赛马横条报「从 rail 进入赛马要精准点击那个箭头小图标，也太麻烦了，怎么设计」。

**判据：功能设计遗漏收口** —— 行尾曾**并排**三件东西：`[继续]`（打断态）+ `↗`（13px，20×20px 热区）+ `>`（`RailChevron`）。两个箭头视觉撞脸，且「进赛马页」这条**最高频**动作被塞进最小热区；而整条 300+px 宽的横条点击后只做「原地展开看各角色一行状态」，在待决策 / 需处理 / 打断态既解决不了问题、还得再点一次才能进赛马页。属「入口热区与高频需求倒置 + 双箭头并排」的设计遗漏。

**落地（用户裁决方案 A）**：

- **① 按状态分流（`mobile/src/components/RaceStatusPill.tsx`）** —— 新增 `canExpandInline = isDonePlan && !raceTerminalNeedsAttention(race) && !race.error`：
  - **未完赛**（进行中 / 待决策 / 待定稿 / 打断 / 报错 / 未交付终态）：**整行（含最右尾标）点按直达赛马页**，`RailRowButton` 与尾标按钮同源 `handleOpenRace`，`aria-expanded` 不再渲染；
  - **正常完赛且有最终方案**：保持整行原地展开产物清单（查看 / 引用），`canExpandInline` 为假时 `useEffect` 自动收起。
- **② 删除 `↗` 小图标，行尾只留唯一 `>`** —— 尾标槽由裸 `RailChevron` 改为 `<button tabIndex={-1} aria-hidden>`，`onClick` 与主行同源，彻底消除「双箭头并排 + 20px 死热区」；`ArrowUpRight` 导入移除。
- **③ 展开区底部补「打开赛马视图」通栏入口** —— 完赛态删掉主行 `↗` 后仍需明确入口进赛马页（看完整赛程 / 审计 / 各选手产物），故在产物清单下方渲染 `t('racePillOpen')` + `ChevronRight` 整行按钮；`RaceArtifactSheet` 挂载门从 `isDonePlan` 收到 `canExpandInline`，与展开区同口径。
- **④ 成员态势网格从「未完赛态展开区」移除** —— 该网格原由 `roles.map` + `EngineIcon` 渲染，仅服务于未完赛态原地展开；该态改为直达赛马页后成死代码，连同 `EngineIcon` 导入与 `roles` 变量一并删除（赛马页角色卡仍是权威展示面，契约 273 的短名/无残片约束不受影响）。

**行为口诀**：**「一个箭头一条命，未完赛整行进赛场；完赛原地看产物，底部再给全览门」**。

**验证**：定向 `npx vitest run mobile/src/components/RaceStatusPill.render.test.tsx mobile/src/components/RaceStatusPill.test.ts` → **2 文件 / 25 例全绿**（含新增「未完赛与需处理态整行/尾标直达赛马页且主行无 `↗`」「未交付终态整行直达」「完赛展开区底部打开赛马视图入口」三组断言，另含打断态「继续」只调 `race.resume` 不跳转的回归）；`test/conformance/rails.conformance.test.ts` 18/19（唯一红项指向桌面 `race/RaceStatusPill.tsx` 的并行会话在途改动）；`npx tsc --noEmit -p mobile/tsconfig.json` 在 `mobile/src` 与 `src/shared` 零错误。按契约 417 **未跑全量**。**待用户实测**：手机端进行中 / 打断 / 需处理的赛马横条整行点按直接进赛马页；完赛有最终方案的横条点按仍原地展开产物清单，底部「打开赛马视图」可进赛马页。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)

---

## 6. 桌面端入口收口：删 20px `↗` + 成员芯片簇管展开（2026-11-18 追加，契约 610）

**用户诉求**：实拍桌面端输入框上方赛马横条报「赛马 rail 想进入赛马，点击那个小图标，这入口也太小了，很麻烦，怎么设计」。用户先确认「还是想保留不离开对话、原地瞄一眼各选手进度」的能力，随后裁决采用**方案 A · 做法 1**（未完赛整行直达赛马 + 盘活成员芯片簇当展开开关）。

**判据：功能设计遗漏收口** —— 与手机端 2026-11-15（§5）同型问题在桌面端漏了对齐：行尾 `↗`（`ArrowUpRight`，`h-5 w-5` 即 20×20px 热区）是进赛马视图的**唯一**入口，却夹在成员芯片簇与耗时 / 尾标 `>` 之间，两个箭头视觉撞脸；而整行 700px+ 的**最大**热区点击只做「原地展开各角色一行状态」，正常完赛的展开区里连全览入口都没有，只能硬点那 20px 图标。

**落地（`src/renderer/src/components/race/RaceStatusPill.tsx`）**：

- **① 删 `↗` + 按状态分流** —— 头部主行 `onClick` 改为 `canExpandInline ? 展开/收起 : goRace()`，`expanded` 仅在 `canExpandInline` 时下发；删掉 20×20px 的 `ArrowUpRight` 按钮，双箭头撞脸与「最小热区承担最高频动作」一并消除。判据 `canExpandInline = isDonePlan && !raceTerminalNeedsAttention(race) && !error`（与契约 576 同一口径，语义以 `@shared/race` 为单一真源）：
  - **未完赛与需人工处理终态**（进行中 / 待决策 / 待定稿 / 打断 / 报错 / 未交付）：主行与尾标 `>` 同源 `goRace()` **直达赛马视图**，不再挂 `aria-expanded`；
  - **正常完赛且已交付最终方案**：主行保持原地展开产物清单（查看 / 引用到对话）。
- **② 成员芯片簇升级为「展开开关」** —— 行内 `[● A][● B][● C]` 原本是放进 `actions` 槽的**不可点静态标签**（点它既不展开也不跳转），现收成**单一按钮**：`data-race-members-toggle` + `aria-expanded` + `raceStatusMembersToggle` 提示（`Tip`），展开时底色高亮、末端 8×5 折角箭头 `rotate-180`，点击就地 `setOpen` 展开 / 收起成员态势网格（不跳转）；展开行本身仍可点进赛马视图。挂载判据 `hasMemberToggle = !isDone && memberRows.length > 0`，`sm` 断点以下隐藏（`hidden sm:flex`）避免挤掉 Prompt 摘要。
- **③ 完赛展开区底部常驻「打开赛马视图」通栏入口** —— 产物清单末尾追加 `t('raceStatusActionOpen')` 整行按钮（`RailLeadIcon` 内 `ArrowUpRight` + `RailTrail`）；头部小图标删除后，完赛态仍有显式全览入口，回看不依赖点进某个产物行。
- **④ 状态切变自动收敛** —— `useEffect` 在赛马 id / `sessionId` / `canExpandInline` 变化时 `setOpen(false)`，并在 `!canExpand` 时收起，避免「横条已切到别的赛马 / 已进入需处理态，面板还是上一次的展开态」。
- **⑤ 不变项** —— 打断态实心「继续」仍是动作簇里的独立按钮、只调 `raceResume` 不跳转、失败降级为「需要处理」档（契约 94 / 88）；五槽同轴网格、指标列走针与右上角隐藏钮照旧（契约 542 / 441）。
- **⑥ i18n** —— 新增 `raceStatusMembersToggle`（中文「展开/折叠赛马成员状态」/ 英文 `Toggle race member status`），供芯片簇 `Tip` 与 `aria-label` 共用同一文案。

**行为口诀**：**「整行即入口，芯片管展开；完赛看产物，底部留全览」**。

**验证**：定向 `npx vitest run src/renderer/src/components/race/RaceStatusPill.render.test.tsx src/renderer/src/components/race/RaceStatusPill.test.ts test/conformance/rails.conformance.test.ts src/renderer/src/components/RailAlignment.test.tsx` → **4 文件 / 71 例全绿**（含「未完赛态主行与尾标直达赛马页且无 `↗` 小图标 · 点成员芯片组原地展开态势」「完赛正常交付时头部无 `↗` 与金色按钮 · 点击整行原地展开产物且底部提供『打开赛马视图』通栏入口」「终态未交付不走原地展开、点击主行直达赛马视图」三组断言）；`npx oxlint` 定向 0 error；按契约 417 **未跑全量**。**待用户实测**：未完赛横条点主行（含最右 `>`）直接进赛马视图；点成员芯片簇原地展开各选手态势且不跳页；完赛横条展开产物后底部「打开赛马视图」进全览。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
