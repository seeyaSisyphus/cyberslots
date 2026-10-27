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
