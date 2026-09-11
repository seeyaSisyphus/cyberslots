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
  - 废弃生硬的 "1/6" 纯文本，由 6 节点连续轨道直接呈现：双模型规划（planning）→ 交叉反驳（cross_exam）→ 裁判融合（judging）→ 实施执行（building）→ 独立审计（auditing）→ 修复回环（repairing）；
  - 已完成节点呈现实色品牌圆点与深色连接线；当前进行中节点动态挂载 `PlanetOrbit` 行星公转星轨；未开始节点呈现浅灰色弱化态；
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

### 5. 手机端首发赛马宿主会话自动命名（Commit `0e2eb6c`，`src/main/remote/rpcHandler.ts`）

- **问题根因**：
  - 桌面端发赛马经 `raceStore.startRace`，创建成功后立即调用 `chatStore.autoTitleIfDefault`：若宿主会话标题仍为默认「新会话」，立即截取任务前 24 字或异步生成 AI 标题；
  - 手机端发赛马经 WebSocket RPC `race.create`，直接调用主进程 `RaceManager.createRace`，全程绕过了桌面渲染层，主进程未处理宿主会话重命名，导致宿主标题永久停留在「新会话」哨兵状态。
- **落地改法**：
  - `src/main/remote/rpcHandler.ts` 在处理 `race.create` 成功返回 `raceId` 后，复用 `session.send` 同款自动命名逻辑：
    ```ts
    // 手机端首发赛马时用赛马任务自动命名宿主会话（对齐桌面 raceStore.startRace）
    if (req.params.parentSessionId && req.params.task) {
      void autoTitleRemote(req.params.parentSessionId, req.params.task, settings);
    }
    ```
  - 若宿主会话仍为哨兵标题，立即截取任务前 24 字作为兜底标题并持久化推送；若配置了 AI 标题生成则等待主进程生成后一次性落名；期间用户若已手动改名则放弃覆盖，实现跨端体验绝对对齐。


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
2. **`mobile/src/pages/HomePage.raceStrip.test.tsx`（3/3 PASS）**：
   - 验证首页赛马条移除「赛马进行中」和「进入赛场」等文字噪声，优先展示标题与环节名；
   - 验证进行态赛马图标挂载公转 Loading 动效，打断态显示「已停止」。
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
