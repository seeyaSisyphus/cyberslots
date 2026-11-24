# 4.144 移动端赛马全链路 UI 视觉重构 · 天体引力公转星轨 Loading 动效 · 赛马详情页阶段状态机与进度面板 · 手机端首发赛马宿主会话自动命名

> 对应更新：2026-09-11 追加 · 归属模块：移动端 / 大模型赛马 / UI与状态机 · 涉及端：移动端 PWA / 手机浏览器 / 桌面端主进程 · 模块编号：§4.144

## 一、背景与用户痛点

在 CyberSlots（赛博老虎机）中，多模型竞争式赛马（Model Racing，§4.20）是核心高级规划与实施工作流。随着移动端 PWA 远程控制能力的不断完善，用户越来越多地在手机端发起并跟踪赛马全生命周期。

然而在早期的移动端赛马实现中，直接沿用了部分桌面端状态与粗粒度组件，在移动端窄屏视口与触控交互下暴露出多处严重的视觉与体验缺陷：
1. **状态指示生硬且缺乏品牌动效**：
   - 赛马进行中、选手规划中、顶栏行条及首页赛马卡中，大量使用简陋的 7px 单独状态小圆点（`dotStyle`，黄色呼吸闪烁）；
   - 状态点不仅脱节于整体卡片设计，且缺乏赛马竞争场景应有的高级仪式感与品牌专属动态反馈。
2. **顶栏与赛程进度面板信息冗余**：
   - 赛马详情页（`RacePage.tsx`）顶栏此前显示粗糙的阶段名与 "1/6" 纯文本计步器，与下方阶段卡片形成信息重叠；
   - 顶栏包含生硬的文本返回按钮与过长对话跳转链接，在小屏设备上挤压标题、极易换行错位。
3. **卡片文字折行与文字噪音**：
   - 赛后统计卡（`RaceStatsCard.tsx`）在长用时（如 `1m 23s`）或小屏下，用时与表头发生意外折行，破坏表格对齐；
   - 首页赛马卡（`HomePage.tsx`）常驻「赛马进行中」和「进入赛场」等冗余文字，占据宝贵的标题展示空间；
   - 决策等待卡（`RaceDecisionCard.tsx`）AI 初审等待态 Loading 图标继承了深色墨色，未能高亮显示品牌金色。
4. **手机端首发赛马宿主会话未自动命名（功能设计遗漏）**：
   - 用户在手机端新建会话后直接通过加号菜单发起赛马（`race.create`）；
   - 赛马创建全程不经过渲染层的 `sendPromptTo`，宿主会话在侧栏与标题栏一直挂着「新会话」哨兵标题，即使赛马已跑完也未自动重命名；而桌面端 `startRace` 会自动截取任务前 24 字或异步生成 AI 标题，移动端存在跨端功能遗漏。

---

## 二、核心架构与分层落地

本轮重构从天体轨道动效、赛马详情页状态机、首页与行条降噪、以及宿主会话自动命名全链路收口：

### 1. 🪐 行星引力公转星轨 Loading 动效体系（Commit `b45e4e8`）

为赛马核心场景量身定制天体引力公转动效，彻底废弃孤立的 7px 状态小黄点：
- **`PlanetOrbit`（行星环绕天体引力轨道）**：
  - 由细腻金色虚线引力轨道环（`stroke="var(--accent)" strokeWidth="0.8" strokeDasharray="2 2.5"`）作为天体公转轨道；
  - 顺时针公转行星系统（`engine-orbit-ring`，`transformOrigin: 19px 19px`）：
    - **主行星 (12点方向)**：带引力微晕与高光的核心天体（底衬 `var(--accent)` 微晕 + 实色 `var(--brand-star)` + 纯白反光高光点）；
    - **次行星 (4点方向 120° 间距)**：带微光的小行星天体（直径 1.5px）；
    - **伴星芒 (8点方向 240° 间距)**：采用四角凹菱形星芒路径（`starPath`），挂载 `brand-sparkle` 错峰脉冲动效。
  - 应用于赛马详情页（`RacePage.tsx`）当前正在进行的赛程环节圆球节点，直观表达任务正处于多模型引力熔炉中高速演进。
- **`RacerEngineBadge`（选手与实施角色引擎图标圆片）**：
  - 选手（Racer A/B/C）、实施者（Builder）引擎图标圆片外层赋予微金高亮底衬与 `ring-1 ring-accent/35` 柔光；
  - 运行态时在圆片外围叠加 32×32 的迷你引力星轨与公转星芒群；已完成状态平滑切回静态底衬并附注「已冲线 🏁」，彻底移除独立的小圆点。
- **`RaceHorseOrbitIcon`（赛马状态胶囊马头星轨）**：
  - `RaceStatusPill.tsx` 中移除旧版 `dotStyle`；
  - 赛马图标圆片内置 🏇 表情符号，运行态外层挂载 32×32 金色引力公转星芒绕转；被打断/停止态平滑停转并收敛为静态浅底。

### 2. 赛马详情页顶栏与 6 节点赛程进度重构（`RacePage.tsx`）

- **顶栏极净化**：
  - 纯图标返回箭头（`ChevronLeft`，点击返回首页或前序页面）；
  - 单行主标题截断（`text-[16px] font-semibold truncate`）；
  - 纯图标中止按钮（实心 `Square size={12} fill="currentColor"`），常态中性墨（`text-ink-faint`）、仅点按态转红（2026-09-11 收敛，详见 §4.153），点击触发防误触二次确认弹窗；
  - 将「所属对话」超链接解耦移出顶栏，彻底消除窄屏下的多行堆叠与挤压。
- **赛程进度轨道（6 节点时间轴）**：
  - 废弃生硬的 "1/6" 纯文本，由 6 节点连续轨道直接呈现：双模型规划（planning）→ 交叉反驳（cross_exam）→ 裁判融合（judging）→ 实施执行（building）→ 独立审计（auditing）→ **统计（done）**；
    - **文档漂移修正（2026-09-26）**：此处原写第 6 节点是「修复回环（repairing）」，与实现不符 —— 轨道取 `RACE_STAGE_ORDER.filter(s => s !== 'config')`，第 6 项是 `done`（`raceStageShortDone: '统计'`）；修复回环在 `RACE_STAGE_ORDER` 里根本没有独立位（它是审计失败后的回环分支），2026-09-26 起由**节点下方的虚线回环弧**承载（详见 §4.20 同日条目）。
  - 已完成节点呈现实色品牌圆点与深色连接线；当前进行中节点动态挂载 `PlanetOrbit` 行星公转星轨；未开始节点呈现浅灰色弱化态；
  - **修复回环弧（2026-09-26 追加）**：执行（第 4 格中心）与审计（第 5 格中心）之间画同桌面 `RaceCircuit` 同几何的虚线 U 形弧 + 「⟲ 修复第 n 轮」；回环进行中弧线转 err 色并呼吸，审计节点同步转「回环态」（err 边框 + 数字，不再显示成未达灰）。手机端无回看机制，故弧线仅展示、不可点。
  - 赛马打断（`interrupted=true`）或完成（`stage=done`）时，当前节点立即停止公转动效，避免误导用户任务仍在运行。

### 3. 统计卡不折行与决策卡主体色收口（`RaceStatsCard.tsx` / `RaceDecisionCard.tsx`）

- **`RaceStatsCard.tsx`**：
  - 用时数值与明细表头统一挂载 `whitespace-nowrap` 样式类；
  - 确保无论用时文本多长（如 `1m 23s`、`12m 45s`），数值均在单行整齐展示，彻底消除表头或数值断行错位。
- **`RaceDecisionCard.tsx`**：
  - 决策卡中「AI 初审评审中」状态卡（`WaitingCard`）的 loading 图标显式注入 `color="var(--accent)"`，确保在任何浅色或纯白背景下均以高饱和度金色呈现。

### 4. 首页赛马任务条信息降噪（`HomePage.tsx`）

- **去文字噪声**：
  - 彻底移除卡片内部占位的「赛马进行中」和「进入赛场」等死板文本；
  - 优先展示赛马任务的真实描述/标题，右侧靠齐展示当前环节名与耗时标签；
  - 左侧马头图标圆片同步升级为 `RaceHorseOrbitIcon`，运行态自驱引力星芒公转，被打断时右侧明确展示「已停止」。

#### 4.1 多赛马自适应聚合卡片（功能设计遗漏补齐）

- **根因**：提示条最初按「单条即时通知条」定位设计，过滤后直接 `.sort((a,b) => b.updatedAt - a.updatedAt)[0]` 取最新一场 —— 末尾的 `[0]` 切片把其余赛马整体丢弃。多场并发（或在跑 + 待决策并存）时，用户无法在首页感知其余赛马的态势与待办。属**功能设计遗漏**：只规划了单场展示，漏了多场并发的信息架构。
- **行动紧迫度排序真源**：
  - `racePriorityScore(r)`：待决策/待定稿（3）> 异常 / 未交付 / 打断（2）> 进行中（1）；
  - `compareHomeRace(a, b)`：先比紧迫度，同级内按 `updatedAt` 降序；
  - `isRaceRunning(r)`：统一「正在跑」判据（未终结且无任何需人工介入的状态），供**多场头部 / 展开列表行 / 单场卡片**三处消费 —— 三处同口径是硬要求，否则同一场赛马在头部与列表行会呈现不同的状态指示（星轨 vs 静态点）。
- **自适应形态（1 场直显 / 多场手风琴）**：
  - 仅 1 场：保持原有单行直显（圆片动效 + 任务标题 + 右侧环节名），零新增层级；
  - ≥2 场：升级为聚合卡片。收起态单行呈现「`{n}` 场赛马进行中」+ 紧急徽标（按 **待决策琥珀呼吸 > 失败红 > 打断琥珀** 择一显示，与 `RowIndicator` 的状态映射同源）+ 右侧 `展开 ⌵`；点击头部经 `CollapsibleGroup` 播放 240ms 平滑展开，逐场展示状态指示、任务标题与环节名，点击任一行直达 `#race/:id`。
- **展开列表限高内滚**：`no-scrollbar max-h-[232px] overflow-y-auto overscroll-contain`。两条理由缺一不可：① 防长列表把下方会话区顶出视口；② `SwipeRail` 离场动画（`.rail-row-out`）首帧 `max-height: 320px` —— 卡片总高必须低于它，否则左滑隐藏时会被先钳到 320px 再收拢（高度跳变）。内滚用 `no-scrollbar` 而非显式滚动条：避免滚动条出现/消失造成横向宽度抖动（同 §4.98 轻量滚动条口径）。
- **批量 Snooze 与撤销**：外层 `SwipeRail` 左滑一键隐藏当前全部可见赛马，逐个按 `raceNoticeSignature` 落库 `raceNoticeDismissed`（签名机制保障「有新进展自动重现」）；撤销**刻意依赖闭包捕获** —— `SwipeRail` 把 `onUndoDismiss` 作为函数对象存进 toast，闭包内的可见集仍是关闭前的非空快照。改用 ref 记「本次关掉了谁」反而更差：第二批关闭会覆盖 ref，点旧 toast 的撤销会跨批次串味。
- **i18n 四处齐备**：`raceHomeMultiTitle` / `raceHomeMultiDecision` / `raceHomeMultiAttention` / `raceHomeExpand` / `raceHomeCollapse` 在手机端 `zh.ts` / `en.ts` / `types.ts` 与桌面 `src/renderer/src/i18n/domains/race.ts` 同步补齐，占位符 `{n}` 双端与端内严格一致；英文采用分词形式（`{n} awaiting decision` / `{n} needing attention`）规避单复数动词一致性。
- **测试**：`mobile/src/pages/HomePage.raceStrip.test.tsx` 新增「多场聚合收起/展开 + 优先级排序 + 批量隐藏与撤销」用例（全套件 5/5 PASS）；`HomePage.raceNoticeDismiss.test.tsx` 10/10 PASS 保证单场契约零回归；按契约 203 做三处变异自检（撤销改 no-op / 砍掉优先级排序 / 砍掉多场分支）**逐条确认转红**后还原复验绿。

#### 4.2 首页赛马提示卡去黄底与中性卡体系收口（2026-11-25，契约 681）

- **用户诉求**：附手机端首页实拍截图反馈「顶部赛马黄色背景太重了，抢占了视觉重心。根据整体风格好好设计下」。
- **判据（设计规范遗漏）**：卡片原为整块 `color-mix(in srgb, var(--accent) 10%, var(--bg-panel))` 底 + `30%` 金边，图标圆片再叠 `16%` 品牌金底，环节名 `text-accent` —— 首页第一屏一块整金黄压过下方中性灰白 / 深曜石体系的会话卡、项目组头与待审批卡。既有契约只规划过「金色高亮提示条」（契约 71 / 105）与「列表行去彩色底」（契约 149）、「图形信号充足即去同义文字」（契约 356），漏了「常驻提示卡与列表同源」。
- **改法**：
  - **tone 表单一真源** `cardChromeStyle(tone)`：`running` 走中性底 `color-mix(in srgb, var(--bg-panel) 82%, var(--bg))` + `1px solid color-mix(in srgb, var(--line) 80%, transparent)` + `0 1px 2px`（`ink` 4%）；`decision` / `interrupted` 只换语义细边框（`warn` 34% / 28%）；`error` 才用极淡语义底（`err` 4% + 32% 边）。单场与多场共用同一张表。
  - **状态三通道**：图标圆片 `RaceHorseDisc`（`h-7 w-7`）恒中性底 `var(--bg-hover)`，仅 `running` 叠 `ring-1 ring-accent/35` + `PlanetOrbit targetSize={28}` 星轨；非运行态靠右上角 2px 状态点（待决策 `accent` 呼吸 / 失败 `err` / 打断 `warn`）。环节名 `stageLabelClass`：进行中 `text-ink-soft`、待决策 `warn`、失败 `err`；行尾箭头中性态 `text-ink-faint`。多场头部紧急徽标 `rounded-full` → `rounded-md` 语义微标（10.5px），按「待决策 > 失败 > 打断」互斥择一。
  - **组件抽离**：单场 / 多场两段内联 JSX（展开态 `racesExpanded`、徽标计数、`HomeRaceResumeChip` / `HomeRaceBatchResumeChip` 接线）抽成 `mobile/src/components/HomeRaceNoticeCard.tsx`；`HomePage.tsx` 只保留 `<HomeRaceNoticeCard races={visibleHomeRaces} … />`，净减约 230 行（`arch-budget-guard` 新增越界 0）。
  - **展开区对轴**：去掉行间 `divide-y` 硬线，改头部 `line` 40% 微细线 + `space-y-0.5` 留白；行首状态槽 `w-7`（28px）与头部圆片同宽，外层 `px-1.5` + 行按钮 `px-1.5` = 12px 与头部 `pl-3` 同轴贯通。
- **不变项**：左滑隐藏 + 签名自动重现（Snooze）、行动紧迫度排序、多场限高内滚 `max-h-[232px]`、就地续跑胶囊、`#race/:id` 直达与 i18n 键全部不动。
- **测试**：`mobile/src/pages/HomePage.raceStrip.test.tsx` 新增 2 例并强化 1 例（进行态背景含 `var(--bg-panel)` 且不含 `var(--accent)`、边框含 `var(--line)`、圆片底 `var(--bg-hover)`、环节名 `text-ink-soft`；待决策态中性底 + `warn` 细边；展开行状态槽 `w-7` 与微标 `rounded-md`）。定向 `npx vitest run mobile/src/pages/HomePage.raceStrip.test.tsx mobile/src/pages/HomePage.raceNoticeDismiss.test.tsx` **17 例全绿**，`HomePage.*` 19 套件 **117 例全绿**；`typecheck:mobile` / `typecheck:web` / `typecheck:tests` / `lint` / `build:mobile` / `i18nEnglishPurity` 通过。真机连线上游桌面**待用户实测**。

### 5. 手机端首发赛马宿主会话自动命名（Commit `0e2eb6c`，`src/main/remote/rpcHandler.ts`）

- **问题根因**：
  - 桌面端发赛马经 `raceStore.startRace`，创建成功后立即调用 `chatStore.autoTitleIfDefault`：若宿主会话标题仍为默认「新会话」，立即截取任务前 24 字或异步生成 AI 标题；
  - 手机端发赛马经 WebSocket RPC `race.create`，直接调用主进程 `RaceManager.createRace`，全程绕过了桌面渲染层，主进程未处理宿主会话重命名，导致宿主标题永久停留在「新会话」哨兵状态。
- **落地改法**：
  - `src/main/remote/rpcHandler.ts` 的 `raceCreate` 方法在成功调用 `race.create(...)` 创建赛马后，追加调用 `this.autoTitleRemote(meta.id, prompt)`（复用 `session.send` 同口径的自动命名服务）：
    ```ts
    // 首条消息即赛马：宿主会话仍是默认标题时，用赛马任务命名（桌面 raceStore
    // startRace 的 autoTitleIfDefault 同口径）。
    this.autoTitleRemote(meta.id, prompt);
    ```
  - 若宿主会话仍为默认哨兵标题（「新会话」/「New chat」），未配置 AI 标题生成时立即截取任务 prompt 前 24 字作为兜底标题并持久化推送；若配置了 AI 标题生成则等待主进程生成后一次性落名（失败回退截取式）；期间用户若已手动改名（标题离开哨兵状态）则自动放弃覆盖，杜绝冲刷用户自定义标题，实现跨端体验绝对对齐。


### 6. 发起赛马抽屉 Prompt 语音输入（STT）与在途发令收录（`RaceFireSheet.tsx`，详见 §4.148）

- **Prompt 输入框语音入口**：在发令 Prompt 输入框右下角嵌入麦克风控制按钮，空闲态为灰底麦克风、录音态变形为红底白方块并展示 `VoiceInputOverlay` 声浪脉冲与跳字转写；
- **直接发令自动收录（`finishVoiceInput`）**：录音过程中直接点击「发令 ▶」主按钮时，表单提交函数同步调用 `finishVoiceInput` 自动合并在途文本后直接创建赛马，杜绝未停止录音即发令导致的提示词丢失；
- **抽屉关闭安全清理与返回键分层拦截**：关闭弹层或组件卸载立即 `abort()` 客户端连接并递增 epoch 销毁生命周期；系统物理返回键优先停止录音，再退出发令抽屉。
---

## 三、研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范】中追加第 71 条硬性规范：

> 71. **移动端赛马全链路天体星轨动效与去文字噪声规范（强制）**：赛马进行中状态指示严禁使用脱节的独立黄色/彩色状态圆点；进行态赛马图标圆片（`RaceHorseOrbitIcon`）、选手引擎图标（`RacerEngineBadge`）与赛程进度节点一律挂载顺时针金色引力公转星轨动效（`PlanetOrbit`，`engine-orbit-ring` + 错峰脉冲星芒）；首页赛马卡与 Rail 行条严禁堆叠「赛马进行中」、「进入赛场」或「赛马 · 」等冗余文字噪音，优先展示赛马任务标题并在右侧展示精炼环节名；首发赛马宿主会话必须复用 `autoTitleRemote` 自动截取前 24 字或异步生成 AI 标题，杜绝宿主残留「新会话」哨兵标题。

---

## 四、自动化测试与验证

自动化测试全面覆盖本次赛马 UI 动效、排版与状态机：
1. **`mobile/src/pages/RacePage.test.tsx`（6/6 PASS）**：
   - 验证进度栏不渲染旧顶栏阶段名与 "1/6"，由 6 节点轨道直接呈现赛程；
   - 验证 planning 进行态环节节点渲染行星环绕天体动效；
   - 验证 interrupted 打断态与 done 完成态不渲染活跃公转动画；
   - 验证选手区进行中引擎图标挂载行星 Loading，已完成选手显示「已冲线 🏁」；
   - 验证顶栏纯图标返回、纯图标中止、单行大标题且所属对话解耦移出。
2. **`mobile/src/pages/HomePage.raceStrip.test.tsx`（5/5 PASS）**：
   - 验证首页赛马条移除「赛马进行中」和「进入赛场」等文字噪声，优先展示标题与环节名；
   - 验证进行态赛马图标挂载公转 Loading 动效，打断态显示「已停止」；
   - 验证多场（≥2）赛马聚合卡片默认收起、展示「{n} 场赛马进行中」与紧急徽标、点击展开全量列表且待决策赛马按行动紧迫度排在首位；
   - 验证批量左滑隐藏后逐个落库关闭签名、点 Toast「撤销」完整还原（闭包快照不读已为空的可见集）。
3. **`mobile/src/components/RaceStatusPill.render.test.tsx`（1/1 PASS）**：
   - 验证 Rail 行条赛马图标挂载行星 Loading，无独立小黄点，环节名在右侧且无「赛马 · 」前缀。
4. **`mobile/src/components/RaceStatsCard.test.tsx`（1/1 PASS）**：
   - 验证用时数值与表头均包含 `whitespace-nowrap`，长用时（`1m 23s`）不发生折行。
5. **`mobile/src/components/RaceDecisionCard.test.tsx`（1/1 PASS）**：
   - 验证 AI 初审评审等待卡 Loading 图标 fill 严格为 `var(--accent)`。
6. **全量验证**：
   - 赛马相关 5 套件共 12 项测试全部通过（4.40s）；
   - `npm run typecheck` 双配置类型检查通过。

7. **`mobile/src/components/RaceFireSheet.voice.test.tsx`（2/2 PASS）**：
   - 验证发令 Prompt 输入框显示麦克风按钮并成功唤起 VoiceInputOverlay 录音；
   - 验证录音中直接点击发令按钮自动收录转写文本并发起赛马。

> 注：赛马发令后的移动端决策与审计闭环、人工放行二段确认、选手管控（剔除/重试）、产物全屏审阅抽屉以及泳道直播按需快轮询与 tail 截断机制，详见 [§4.151 移动端赛马决策审计与产物审阅全闭环 · 人工放行二段确认 · 选手剔除重试与初审采纳 · 泳道直播按需快轮询与 tail 截断](04-151-mobile-race-decision-audit-and-tail-stream.md)。
---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
