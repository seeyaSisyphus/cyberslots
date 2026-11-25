# 4.148 移动端赛马结果卡跨端投影与同构渲染 · 泳道进行态角色圆片星轨环绕 · 宿主会话完赛最终方案常驻入口 · 产物芯片引擎模型标识

> 对应更新：2026-09-11 追加 · 归属模块：移动端 / 大模型赛马 / 远程协议与 UI · 涉及端：移动端 PWA / 手机浏览器 / 桌面端主进程 · 模块编号：§4.153

## 一、背景与用户痛点

桌面端自 2026-08-05 起具备「赛马结果回流宿主对话」能力（§4.20）：赛马完成时把最终方案与执行结果发回宿主对话引擎，并渲染为专属的**赛马结果卡片**（标题行 + 审计/交付徽标 + 折叠展开最终方案正文 + 跳转赛马全程）。手机端在远程控制能力开放后暴露出四处跨端断层与视觉瑕疵：

1. **手机端看不到赛马结果卡，方案以普通黄色用户气泡呈现**：
   - 手机可渲染消息投影 `toRemoteMessages` 的注释与实现明确写着「剥 `attachments/selections/webDebugCard/raceResult` 与工具正文」；
   - 结果卡依赖的 `raceResult` 标记字段在投影阶段被整体剥离，`mobile` 侧 `RemoteMessage` 协议也没有该字段，手机端只能把「以下是刚完成的方案赛马结果…」整段汇报按普通用户消息渲染成黄色气泡，长正文不可折叠、审计与交付状态不可见、无法一键跳转赛马全程。
2. **赛马正常交付后，宿主会话里的赛马入口直接消失**：
   - 移动端行条赛马选择器 `activeMobileRace` 此前只保留「未完成赛马」「当前会话是角色会话」与「意外终结（`delivered === false`）回看排查」三类；
   - 赛马正常跑完并交付（`stage === 'done' && delivered === true`）后，宿主会话行条不再命中任何分支，用户在会话内既回不了赛马、也看不到最终方案，只能靠记忆回首页找。
3. **泳道详情抽屉头部的角色圆片缺星轨动效、完赛无冲线标识**：
   - 赛马全链路已沉淀「进行态一律挂金色引力公转星轨」（§4.144 第 71 条），但泳道详情抽屉（`RaceLaneSheet`）头部角色引擎圆片仍是静态方形盒 + 旁边并排一个 `BrandSpinner`，下沿状态行又叠加一颗独立状态圆点，形成「星轨/圆点/脉冲」三套并行指示；
   - 完成态仅显示文字「已冲线」，与选手区、进度节点的冲线语义呈现不同构。
4. **产物芯片不分引擎、顶栏中止按钮常驻红底，赛马详情页信息量不足且噪**：
   - 产物列表（方案 A/B/C、反驳 A/B/C、最终方案）此前只有文字标签，用户看不出某份方案是哪个引擎/模型产出的，跨模型对比时无法归因；
   - 顶栏中止按钮常驻 `var(--err)` 红底红字，在无操作意图时也持续抢占视觉注意力并增加误触风险。

根因归属：① 属**功能设计遗漏（跨端协议投影未同步）**——桌面端新增结果卡标记字段时，远程消息投影未同步放行该字段，属「桌面新增卡片能力、远程投影按旧白名单继续剥离」的跨端收口遗漏；② 属**功能设计遗漏（入口生命周期规划不全）**——`activeMobileRace` 只按「进行中 / 被打断 / 异常终结」规划了赛马入口的存续，漏掉了「正常交付后仍要保留最终方案回看入口」这一生命周期分支；③④ 属视觉与交互规范收口（沿用既有第 71 条星轨契约与中性墨降噪口径）。

---

## 二、核心架构与分层落地

### 1. 赛马结果卡跨端协议投影（`src/shared/remote.ts` / `src/main/remote/settingsProjection.ts` / `mobile/src/rpc/protocol.ts`）

- **共享投影类型（`src/shared/remote.ts`）**：新增 `RemoteRaceResult`，为桌面 `UnifiedMessage.raceResult` 的同构精简投影，字段保持一一对应——`raceId` / `prompt` / `finalPlan` / `version` / `delivered` / `overridden?` / `auditPassed` / `repairRound`；
- **`RemoteMessage` 放行字段**：`kind: 'user'` 分支追加可选 `raceResult?: RemoteRaceResult`；投影函数注释同步修正为「剥 attachments/selections/webDebugCard 与工具正文，`raceResult` 以精简投影保留」；
- **投影不再剥离（`settingsProjection.ts`）**：`toRemoteMessages` 的 `case 'user'` 分支补 `raceResult: raw.raceResult`，与 `imageCount` 同层透传；
- **移动端协议同步（`mobile/src/rpc/protocol.ts`）**：`RemoteRaceResult` 与 `RemoteMessage` 同步定义（该文件为移动端协议副本，注释标注与 `src/shared/remote.ts` 同步维护）。

### 2. 手机端赛马结果卡同构渲染（`mobile/src/components/MessageBubble.tsx`）

- **分派前置（`kind === 'user'` 分支）**：`msg.raceResult || isRaceResultText(msg.text)` 命中即渲染 `RaceResultDivider`，不再落入 `UserMessageBubble`；
- **历史消息兼容回退（`isRaceResultText` / `parseRaceResultText`）**：无 `raceResult` 字段的旧消息（离线历史、旧版桌面推送）按「`【最终方案` + （`以下是刚完成的方案赛马结果` / `【任务】` / `【执行结果】`）」特征识别，并从正文解析出 `prompt` / `finalPlan` / `version` / `auditPassed` / `overridden` —— **`raceId` 无法从正文可靠取得**，故 legacy 文本消息不出现跳转按钮（最新实现 `effectiveRaceId = result?.raceId`）；
- **节点形态（最新：2026-10-01 起由可折叠大卡改为轻量里程碑节点，2026-11-25 再加轻底衬成卡；与桌面 `RaceResultDivider` 同构）**：
  - 卡片壳体：`data-race-result-card` + `my-2 w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-1 rounded-2xl border border-line/40 bg-bg-hover/65 px-3 py-2`，**无阴影** —— 底色取用户提问气泡同一 `--bg-hover` token 的 65% 混色（气泡是本色，卡片轻一档），只求「一眼分得开」，不抢正文与提问气泡的层级；
  - 内容：🏇 + 「赛马完成 · 最终方案」+ 等宽版本徽标 `v{n}` + 审计通过/未通过（`bg-ok/10` / `bg-warn/10`）+ 交付态（已交付 / 已交付（人工放行）/ 未交付）+ 修复轮次 `raceResultRepairRound`（`repairRound > 0` 时出现）+ 「查看完整赛马」（`window.location.hash = '#race/<raceId>'`，仅 `raceId` 存在时）；
  - **已退场形态**：可折叠展开区「📋 最终方案」、人工放行告警条（`bg-warn/5`）、「💡 可直接在下方就方案提问」提示行 —— 方案正文改由赛马 Rail 与赛马页回看（2026-10-01 收口，避免在长文流里展开数百行）；
  - 窄屏行为：折行由卡片内 `gap-y-1` 承担，旧版「内层 `shrink-0` + 两侧 `flex-1` 横线在折行时被压成 0 宽」的坍缩已根治。

### 3. 宿主会话完赛最终方案常驻入口与抽屉查看（`mobile/src/components/RaceStatusPill.tsx`）

- **选择器新增第 4 优先级（`activeMobileRace`）**：在「未完成 → 角色会话 → 意外终结未交付」之后，追加 `doneWithPlan` 分支——`stage === 'done'` 且（`hasFinalPlan` 或 `finalPlanVersion > 0`）的赛马按 `updatedAt` 倒序取最近一场，使正常交付的赛马在宿主会话行条中常驻；
- **行条标题语义化**：完赛且已有最终方案时，阶段文案由「已完成」升格为「最终方案 vN」（`raceFinalPlanTitle` + 版本号），明确该入口指向方案回看；
- **点击行为分流（`handleRowClick`）**：命中 `isDonePlan` 时不再折叠展开角色列表，改为直接打开 `RaceArtifactSheet` 最终方案抽屉（`kind={viewPlan ? 'finalPlan' : null}`，`roleConfig={race.roles.judge}`、标题同行为「最终方案 vN」）；其余阶段保持原有折叠/展开行为。

### 4. 泳道详情进行态角色圆片星轨环绕（`mobile/src/components/RaceLaneSheet.tsx`）

- **圆片几何与底衬**：角色引擎圆片由方形盒（`rounded-xl` + 独立边框）升级为圆形（`rounded-full` + `transition-all duration-300`）；运行态追加 `ring-1.5 ring-accent/35 shadow-sm` 柔光与 `color-mix(in srgb, var(--accent) 12%, var(--bg-hover))` 微金底衬，引擎图标 16px 收敛为 15px；静态态底衬统一 `var(--bg-hover)`；
- **引力星轨动效（新增 `starPath` 四角凹菱形星芒路径）**：运行态在圆片外层挂载 40×40 SVG——金色虚线引力轨道环（`r="17.5"`、`stroke="var(--accent)"`、`strokeDasharray="1.5 2.5"`、`opacity="0.35"`）+ `engine-orbit-ring` 顺时针公转星芒群（12 点主星芒 `r=3.4` / 4 点次星芒 `r=2.6` / 8 点伴星芒 `r=2.2`，错峰 `brand-sparkle` 脉冲，`fill="var(--brand-star)"`）；
- **去重复指示**：移除圆片旁并排的 `BrandSpinner`；下沿状态行在 `running` 态不再叠加独立状态圆点，仅以 `fontWeight: 500` + `var(--accent)` 文字表达进行中，消除星轨/圆点/脉冲三重并行；
- **完赛冲线旗**：抽屉头部 `state === 'finished'` 的状态文案统一为「已冲线 🏁」，与选手区、赛程进度节点的冲线语义呈现同构。

### 5. 顶栏中止按钮中性墨收敛（`mobile/src/pages/RacePage.tsx`）

- 中止按钮由常驻红底红字（`color-mix(var(--err) 12%, transparent)` + `var(--err)`）改为中性墨纯图标：常态 `text-ink-faint`，`hover` 转 `text-ink-soft`，仅 `active` 态转红（`active:text-err active:bg-err/10`）；
- 图标由 `OctagonX size={15}` 换为实心 `Square size={12} fill="currentColor"`，与同排纯图标返回箭头尺寸与风格统一；`aria-label` 与二次确认弹窗防误触逻辑不变。

### 6. 产物芯片引擎/模型标识与抽屉角色配置胶囊（Commit `727e80c`，`mobile/src/pages/RacePage.tsx` / `mobile/src/components/RaceArtifactSheet.tsx`）

- **产物芯片携带归属（`RacePage.artifactChips`）**：芯片构建时按产物类别反查产出角色的 `roles` 配置，为 `planA/B/C` / `rebuttalA/B/C` 附上 `engine` 与 `modelId`，最终方案附上 `roles.judge` 的配置；渲染时芯片内左侧加 12px `EngineIcon`，右侧以 `max-w-[80px]` 等宽截断展示模型名（`opacity-60`），使跨模型对比可归因；
- **产物抽屉头部角色配置胶囊（`RaceArtifactSheet`）**：新增可选入参 `roleConfig`，抽屉头部加底部分割线并在标题右侧渲染「引擎图标 + 模型名」胶囊（`max-w-[220px]`、等宽 10.5px、`var(--bg-hover)` 底衬）；抽屉关闭（`kind === null`）离场动画期间经 `lastRoleConfigRef` 保持最后一份配置，标题与胶囊不闪变。

---

## 三、研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】中追加第 76 条契约：

> 74. **赛马结果汇报跨端投影与宿主回看入口存续契约（强制）**：桌面 `UnifiedMessage.raceResult` 必须随远程消息投影（`RemoteRaceResult`）下发并在手机端以同构结果卡渲染，严禁在 `toRemoteMessages` 中剥离该字段导致手机端把最终方案降级为普通用户气泡；宿主会话的赛马入口生命周期必须覆盖正常交付态（`stage === 'done'` 且已产出最终方案时常驻「最终方案 vN」入口并可直接开抽屉回看），严禁赛马跑完即入口消失。

同时同步 `04-144` 中已过时的中止按钮描述（图标尺寸与配色口径）。

---

## 四、自动化测试与验证

1. **移动端赛马结果卡测试（`mobile/src/components/RaceResultCard.test.tsx`，原 3/3 PASS，现已扩为 4 例）**：
   - 验证含 `raceResult` 的消息渲染为赛马结果卡片而非普通黄色用户气泡（标题「赛马完成 · 最终方案」+ 版本徽标）；
   - 验证历史文本消息经 `【最终方案 vN】` 特征回退解析为卡片（**展开区已于 2026-10-01 随可折叠大卡退场，当前用例不再断言点击展开**）；
   - 验证修复轮次徽标与人工放行告警、最终方案过短告警同桌面端同构呈现（**历史断言，告警条与过短告警随可折叠大卡于 2026-10-01 退场，该断言现已不在最新用例内**）。
   - 2026-11-25 补底衬断言：卡片挂 `data-race-result-card`、`className` 含 `bg-bg-hover/65` 与 `rounded-2xl`、且**不含 `shadow-sm`**；同批新增桌面 `src/renderer/src/components/MessageItem.raceResult.test.tsx`（2 例）覆盖桌面侧同名卡片与 `openRace` 跳转。
2. **泳道星轨与冲线测试（`mobile/src/components/RaceLaneSheet.test.tsx`）**：验证运行态角色圆片挂载引力星轨圆环（`circle[r="17.5"]`、`stroke="var(--accent)"`）与 `engine-orbit-ring` 三星芒（`brand-sparkle` × 3）。
3. **赛马详情页顶栏测试（`mobile/src/pages/RacePage.test.tsx`）**：验证顶栏返回与中止按钮均为纯图标（`button[aria-label="中止"]` 文本为空），所属对话在内容区面包屑胶囊中。
4. **全工程验证**：
   - `tsc --noEmit` 三配置（`tsconfig.node.json` / `tsconfig.web.json` / `mobile/tsconfig.json`）类型检查零错误；
   - 移动端全量测试 **108 个套件 / 461 项单测全部通过**；本轮触点套件复跑 `RaceStatusPill.render` / `RaceLaneSheet` / `RacePage` / `RaceResultCard` 共 4 套件 15 项全通过。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
