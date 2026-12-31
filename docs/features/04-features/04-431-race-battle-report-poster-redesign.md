# 4.431 赛马战报分享图：竞速转播与典藏海报双版式

> 关联：赛马（模型竞速）· 战报分享图（纯矢量 SVG / 2× PNG）· 三主题双版式
> 代码：[`src/shared/raceBattleReportSvg.ts`](../../../src/shared/raceBattleReportSvg.ts) · [`src/shared/raceBattleReportBroadcastSvg.ts`](../../../src/shared/raceBattleReportBroadcastSvg.ts) · [`src/shared/raceBattleReportTheme.ts`](../../../src/shared/raceBattleReportTheme.ts) · [`src/shared/raceBattleReport.ts`](../../../src/shared/raceBattleReport.ts)

## 1. 背景与判据

战报分享图此前的骨架是「苹果极简 F1 领奖台」（`795694004`）：阶梯领奖台 + 大量圆角实体小卡片分区，视觉上仍接近「网页后台卡片堆叠」——挑战者两行、交锋与拦截双栏、交付接力各自被框起来，形成层层套框；同时挑战者只有绝对数值、没有相对胜出的差值，交锋与审计条目也只有文字没有引擎身份。

用户对照外部设计稿提出：**采用「典藏极简骨架」（零框套框 + 强字号反差），但必须保留完整战况信息，并在每个 Agent 名字前挂载 Agent 图标**。

判据：**视觉骨架重设计 + 信息面补齐（功能优化）** —— 不动赛马编排语义与战报数据契约字段（仅做纯增量扩展），也不属纯代码 bug。

**2026-12-30 演进**：用户提出「战报要能生成图片、利于传播」，并明确要求「不要精简版、保留完整信息」。典藏海报虽洁净，但缺少「谁赢 / 怎么融合 / 拦了几个坑 / 花了多少钱」的 3 秒结论，且更适合中文长文插图。据此新增 **`broadcast`（竞速转播）全量旗舰版式并设为默认**，原典藏海报收为 **`editorial`（典藏奖杯）可选版式**，两套共用同一 `RaceBattleReportModel` 与隐私开关（见 §10–§13）。

## 2. 典藏奖杯骨架（`editorial` 版式，`renderRaceBattleReportSvg` editorial 分支）

竖版 ~4:5 社交分享画幅，画布固定 `CANVAS_W = 760`（`OUTER_PAD = 24`、`INNER_PAD_X = 36`，内容区 640），高度按区块实际堆叠动态收口。整张画布**只有一个底色 + 极细分割线 + 字号反差**，无任何实体圆角卡片分区（零框套框）。

自上而下 7 个区块：

| 区 | 内容 | 关键约束 |
|---|---|---|
| 1 报头 | 居中宽距 `CYBERSLOTS` 报头 + 模式/日期副标 + 极克制状态签 | 金属质感渐变仅深色主题启用 |
| 2 任务 | 任务标题（多行收敛）+ 备注竖色条 | 备注不套框 |
| 3 主角 | 胜出 Agent（引擎图标 + 模型名 + P1 签）+ 右侧雕塑奖杯 | 奖杯与主角同区，零字样 |
| 4 融合 | 方案溯源占比分段条 + 带图标的图例 | 只读真实溯源，不参与计算 |
| 5 挑战者 | 排行列表（`OUT` 淘汰位不跳号） | 每行挂引擎图标 + 用时/费用差值 |
| 6 双栏 | 左「对决亮点（交锋 + 审计拦截）」｜右「交付流（状态标 + 修复圆点 + `+N` 溢出）」 | 中间仅一条细竖线 |
| 7 收口 | 开放式 4 项 KPI + 浅底高对比二维码 + 署名行 | 二维码底色恒为浅底 |

**全员 Agent 图标**：胜出选手、挑战者、融合占比图例、交锋双方、初审、裁判、执行与逐路审计员，一律复用共享 `renderEngineGlyphSvg`（跨平台零字体差异）。

## 3. 雕塑感香槟金冠军奖杯（`renderSculptedTrophySvg`）

纯矢量、零位图、零字母——**不出现 `F1` / `P1` 等字样**：三条扭转交织的拉丝金属飘带自阶梯底座盘升，配极淡柔光氛围晕与少量悬浮星芒；深色主题走香槟金、浅色主题降低光晕峰值强度，避免浅底糊成一片。

**门控**：`outcome === 'undelivered' | 'aborted'` 时不渲染奖杯与金粉（未交付 / 中止局不该有冠军视觉），仅真正交付、人工放行与进行中才呈现。

## 4. 真实数据层（`buildRaceBattleReportModel`）

全部派生自真实用量与轨迹，**零编造**：

- `BattleRacerItem` 新增纯数值字段 `durationMs` / `costUsd`（仅内部比较用，不对外暴露）。
- **胜出优势微标**（**2026-12-30 已移除**）：曾以 `advantageBadges` 输出 `快 X%` / `省 X%`，因「对比最近对手的百分比」在群聊语境里易被读成夸大，连同 `posterFasterBadge` / `posterCheaperBadge` 词典键一并删除，改由竞速转播版式的冲线对比条表达相对快慢。
- **挑战者差值** `deltaDurationText` / `deltaCostText`：如 `+23s` / `+1m 12s` / `+¥1.22`；差值 < 1s 或 < 0.01 显示单位时不输出。
- **交锋身份透传**：`BattleMarkdownCritiqueItem` 增 `actorEngine` / `actorModelName` / `targetEngine` / `targetModelName`，使交锋条目可渲染引擎图标；标签改由 `displayIdentity` 派生，避免与看图口径分叉。

## 5. i18n

`BattleReportStrings` 新增 12 条海报专用键（中英同步），集中在 `raceBattleReport.ts` 的 `BATTLE_REPORT_STRINGS`：`posterEyebrow{Task,Fusion,Challengers,Highlights,Crew}`、`posterLabelClash`、`posterLabelAuditCatch`、`posterAuditFixedSub`、`posterCleanPassNote`、`posterFasterBadge`、`posterCheaperBadge`、`posterConsensus`。其中 `posterFasterBadge` / `posterCheaperBadge` 已于 2026-12-30 随优势微标下架；同期新增 30+ 条 `broadcast*` 竞速转播词典键（任务眉标、3 列 KPI、冲线列头、交叉反驳、审计拦截、交付流水线、总账单与角色标签）与 `raceBattleStyle*` 版式切换键。

## 6. 主题

沿用 `BATTLE_REPORT_THEMES` 三套（`onyx` 黑金 / `editorial-light` 暖白 / `pure-studio` 纯净）。奖杯、金粉、报头金属渐变、二维码浅底全部按主题调色，不新增第四套主题。

## 7. 回归守卫（`src/shared/raceBattleReportSvg.test.ts`）

- 断言从「P1 横向居中」翻转为「胜出主角位于挑战者列表**上方**」（`extractTextY`），并校验奖杯 SVG 片段内**无 `<text>`、无 `F1`/`P1` 字样**。
- 未交付局（无胜出）**不得出现奖杯**，且淘汰选手单行截断文本不与右侧 `—` 遥测碰撞。
- 保留交付流状态圆点落在右栏内、英文长回环保留可读等间距断言。
- 2026-12-30 增补双版式守卫：默认 `broadcast` 断言噪点 / 工程网格图层存在、`#D4FF00` 不得回流、胜出皮肤按引擎切换（Antigravity 极光蓝、Codex 翡翠绿）、`undelivered` 冷静回退且无发光滤镜；`editorial` 断言与广播版共存、`快 X%` / `省 X%` 徽标不再出现；`RaceBattleReportModal.test.tsx` 断言默认主题 `onyx-gold`、版式可来回切换且 `方案胜出` 取代 `P1 · 胜出`。

## 8. 验证（2026-12-29 典藏骨架轮）

- 定向 `npx vitest run src/shared/raceBattleReportSvg.test.ts` → **3/3 通过**。
- `npx oxlint`（`raceBattleReportSvg.ts` / `raceBattleReportSvg.test.ts` / `raceBattleReportTheme.ts` / `raceBattleReport.ts`）→ **0 警告 0 错误**。
- 接缝包 `node scripts/run-seam-tests.mjs --files …raceBattleReport*` → **26 项 vitest + 2 项 scripts 全绿**。
- `NODE_OPTIONS=--max-old-space-size=4096 npx tsc --noEmit -p tsconfig.web.json` 与 `-p test/tsconfig.json` → **0 错误**。
- 按契约 417 **未跑全量** `test:full`。
- 样张以无头 Chrome + 真实 Canvas `measure` 渲染 2× PNG（中/英 × 三主题 × 2/3 选手 × 全流程/方案赛/执行审计/审修/未交付/人工放行）逐张目检。

## 9. 待用户实测（典藏骨架轮）

1. 打开任一已完赛赛马 → 「战报」→ 切到「典藏奖杯」版式，分别切换「黑金 / 暖白 / 纯净」主题与「备注 / 隐藏费用 / 显示二维码」，确认竖版海报滚动与缩放舒适、无重叠溢出。
2. 复制 / 下载 2× PNG 粘贴到微信 / X，确认文字与奖杯清晰度正常。
3. 手机扫描右下角二维码，确认跳转 GitHub 仓库。

## 10. 竞速转播全量旗舰骨架（`broadcast` 版式，默认）

独立模块 [`src/shared/raceBattleReportBroadcastSvg.ts`](../../../src/shared/raceBattleReportBroadcastSvg.ts) 导出 `renderBroadcastBattleReportSvg(model, { theme, measure, qrMatrix, idPrefix })`；[`renderRaceBattleReportSvg`](../../../src/shared/raceBattleReportSvg.ts) 在 `options.style` 为 `broadcast`（缺省值）时直接分流，`editorial` 才走原典藏分支。整张图 660px 单列、高度按区块实际堆叠收口，零外部字体 / CDN / 位图。

**材质**：底色 + 28px 极淡工程网格 `pattern` + 四角 `+` 准星 + `feTurbulence`（`baseFrequency=0.82`、`numOctaves=3`、`saturate=0`）轻度噪点 + 斜切红色闪电品牌徽标；`CYBERSLOTS` 走斜体 900 字重，日期 x 按 `letter-spacing` 扩展宽额外补偿 26px，不贴字。

**6 段信息架构**（自上而下）：

| 段 | 内容 | 关键约束 |
|---|---|---|
| 1 报头 | 闪电徽标 + `CYBERSLOTS` + 日期 + 模式 / 参赛模型数副标 + 右侧状态签 | 交付且审计抓到问题时签文变「审计拦截 N 项 · 已交付」 |
| 2 任务行 | `本局任务 //` 眉标 + 任务标题 | 单行收敛、不套框 |
| 3 Hero + 冲线 | 胜出主角（发光图标框 + 模型名）+ 冷静 3 列 KPI + 集成式比例冲线赛道 | 隐藏成本时 KPI 收敛为 2 列；`#1` 行只留「主蓝图 X%」不重复耗时与成本 |
| 4 亮点堆叠 | 全宽「交叉反驳名场面」+「独立审计拦截」 | 审计被隐私开关隐藏时整段不渲染 |
| 5 交付流水线 | 编号角色接力（预审 / 裁判融合 / 代码执行 / 审计）+ 全员矢量 Agent 图标 + 紧凑总账单 | 始终全量，不做折叠 |
| 6 收口 | 克制署名 + 浅底高对比二维码 | 二维码底色恒为浅色，保证任意主题可扫 |

**冲线比例**（`computeLaneProgress`）：胜出者恒 `1.0` 撞线；未胜出但耗时更长的按 `winDur / dur` 落在 `0.46–0.90`；耗时更短但未被选为主方案者停在终点线内侧（`0.60–0.84`，按对手序号递减），**视觉重心与裁决结论一致**；淘汰者压到 `0.36–0.58` 灰底并带红色小断口；无胜出（未交付 / 中止）全部停在终点线前。

## 11. 胜出皮肤与无胜出回退

`DARK_SKINS` / `LIGHT_SKINS` 为完备的 `Record<EngineId, WinnerSkinTokens>`，覆盖 9 个引擎 id（含自定义 ACP 的 `acp` 兜底）：`antigravity` 极光蓝、`claude` 熔岩橙、`codex` 翡翠绿、`kimi` 天青、`omp` 绯紫、`dsh` 深海靛蓝、`opencode` 石板、`pi` 蜜橘、`acp` 亮蓝。

- **只允许一处高光**：胜出模型名、发光图标框、顶条右段渐变与 `#1` 冲线赛道独享品牌色；其余信息一律冷静单色，避免多色争宠。
- **无胜出即降温**：`outcome` 为 `undelivered` / `aborted` 或缺 `winner` 时走 `NEUTRAL_DARK_SKIN` / `NEUTRAL_LIGHT_SKIN`（中性石板灰），且深色主题的发光滤镜 `feGaussianBlur` 整段不注入。
- **零字形复制**：[`raceBattleReportTheme.ts`](../../../src/shared/raceBattleReportTheme.ts) 新增 `renderTintedEngineGlyphSvg`，按同一 `ENGINE_GLYPH_SPECS` 与光学缩放真源出单色字形，供发光图标框着色，不复制任何引擎路径。
- **禁用色**：移除此前抢眼的荧光黄绿 `#D4FF00`，测试中显式断言其不得回流。

## 12. 版式 / 主题默认值与入口

- `raceBattleReport.ts` 新增 `export type BattleReportStyleId = 'broadcast' | 'editorial'`；`BattleRacerItem.advantageBadges` 删除。
- `useRaceBattleReportController` 新增 `style` / `setStyle`，`initialStyle` 默认 `'broadcast'`、`initialTheme` 默认 `'onyx-gold'`；跨赛马切换时用户显式选择仍不被晚到默认冲掉。
- `RaceBattleReportModal` 右侧参数栏新增「海报版式」`SlideTabs`（竞速转播 / 典藏奖杯，`raceBattleStyle*` 中英键），`renderedSvg` 的 `useMemo` 依赖补 `ctrl.style`，切换即时重绘。
- 手机端沿用同一 `useRaceBattleReportController`，无需分叉。

## 13. 验证（2026-12-30 竞速转播轮）

- 定向 `npx vitest run src/shared/raceBattleReportSvg.test.ts src/shared/raceBattleReport.test.ts src/shared-ui/hooks/useRaceBattleReportController.test.tsx src/renderer/src/components/race/RaceBattleReportModal.test.tsx` → **4 文件 / 16 用例全绿**。
- `npx oxlint`（`raceBattleReportBroadcastSvg.ts` / `raceBattleReportSvg.ts` / `raceBattleReportTheme.ts` / `raceBattleReport.ts` / `useRaceBattleReportController.ts` / `RaceBattleReportModal.tsx` / `i18n/domains/race.ts`）→ **0 警告 0 错误**。
- 接缝包 `node scripts/run-seam-tests.mjs --files src/shared/raceBattleReport.ts,src/shared/raceBattleReportSvg.ts,src/shared/raceBattleReportBroadcastSvg.ts,src/shared/raceBattleReportTheme.ts` → **26 文件 / 407 用例全绿**，`check-reuse` / `check-deps` 通过。
- `NODE_OPTIONS=--max-old-space-size=4096 npx tsc --noEmit -p tsconfig.web.json` 与 `-p tsconfig.node.json` → **0 错误**。
- 无头 Chrome + 真实 Canvas `measure` 渲染 13 张 2× PNG（中 / 英 × 三主题 × 2/3 选手 × 全流程 / 方案赛 / 执行审计 / 审修 / 未交付 / 人工放行）逐张目检，长模型名不截断、二维码可扫。
- 按契约 417 **未跑全量** `test:full`。
- **待用户实测**：桌面端打开战报弹窗确认默认即竞速转播版式、切回典藏奖杯正常、`hideCost` 时 Hero 收敛为 2 列 KPI、未交付局无发光庆祝色；微信 / X 粘贴 2× PNG 清晰、手机扫码可跳转仓库。


## 14. 桌面入口体系与迷你海报预览（2026-12-30）

用户反馈「跑完赛马，点击分享按钮才看得到，藏得很深」，且回到主对话后入口直接断了。判据：**入口可见性属功能设计遗漏补齐（功能优化）**——不加自动弹窗、不加红点，只让入口长在必经路径上，并先用真实缩略图勾出「里面有张海报」。

- **全局宿主**：`src/renderer/src/store/raceStore.ts` 新增 `battleReportRaceId` / `openBattleReport(raceId)`（同时 `refreshRace`）/ `closeBattleReport()`；`RaceBattleReportModal.tsx` 导出 `RaceBattleReportModalHost`，`App.tsx` 在 `<RaceSetup />` 下挂载一次；`RaceView` 移除局部弹窗状态，统一走 store。
- **主对话里程碑卡直达**：`src/renderer/src/components/stream/leaves/RaceResultDivider.tsx` 在「查看完整赛马」左侧新增同级 `h-5 items-center` 幽灵按钮「战报」/「Report」，点击直开战报弹窗，不跳转离场。
- **完赛横幅迷你海报预览**：新增 `src/renderer/src/components/race/BattleReportThumbnail.tsx`（`useMemo` 生成一次纯矢量海报 `data:` URL，`42×62px`，`compact` 版 `34×48px`，柔和阴影无实线框，悬停微浮起、点击直开）；`RaceView` 全流程 `done` 横幅右侧与 `PlanOnlyDoneSection` 出口说明行各挂一处，不抢主 CTA。
- **弹窗高度 / 预览宽度**：`RaceBattleReportModal` 限高 `h-[min(90vh,780px)]` → `h-[min(94vh,1180px)]`；预览容器去掉固定 `max-w-[780px]`，改为 `style={{ maxWidth: renderedSvg.width }}`（按海报真实宽度封顶，不再把 660px 海报放大拉高，高屏一屏看完）。
- **验证**：定向 8 文件 42/42（含 `MessageItem.raceResult.test.tsx` 断言 `战报` 按钮调 `openBattleReport` 且保持 `h-5 items-center`、`RaceBattleReportModal.test.tsx` 覆盖 `BattleReportThumbnail` 点击与 `Host` 经 `raceStore` 开关）；接缝包 `race-cross-end, performance-budgets` 57/57 文件 699/699；`tsconfig.web.json` 0 错；按契约 417 未跑全量。

## 15. 战报 UI 偏好记忆（2026-12-31）

用户要求「记住用户在赛马战报里的配置，下次沿用，不是有偏好中心吗，复用」。判据：**偏好持久化属功能设计遗漏补齐**——直接复用现有 UI 偏好中心（契约 804），不新造存储层、不写散落 `localStorage` 字面量键。

- **受管键**：`src/shared/uiPreferences.ts` 新增 `RACE_BATTLE_REPORT_PREFS_KEY = 'cs.ui.raceBattleReport.v1'`、`RaceBattleReportPrefs` 白名单类型、`normalizeRaceBattleReportPrefs` / `decodeRaceBattleReportPrefs` / `encodeRaceBattleReportPrefs`，并注册进 `UiPreferenceValues` / `UI_PREFERENCE_KEYS` / `UI_PREFERENCE_DEFAULTS`。字段：`format`（分享图片 / 详细报告）、`style`（broadcast / editorial）、`theme`、`lang|null`、`currency|null`、`redactPaths`、`hideAuditDetails`、`hideCost`、`showQr`（`lang`/`currency` 的 `null` 表示继续跟随应用级设置，手动切换后记住覆盖）。
- **订阅与版本号**：`src/renderer/src/store/uiPreferenceStore.ts` 新增 `subscribeUiPreference(id, listener)` / `getUiPreferenceVersion(id)`（写失败内存回读、删除/重置也递增）；`BattleReportThumbnail` 用 `useSyncExternalStore` 订阅，偏好变更即时反映到缩略图。
- **控制器（守 R7-P 纯净）**：`src/shared-ui/hooks/useRaceBattleReportController.ts` 新增 `initialPrefs` / `onPrefsChange`，内部收口为单一 `prefs` 状态 + `prefsRef`；仅用户显式操作时回调，挂载 / 水合 / 切赛马绝不回写，同一 tick 连续修改不互相覆盖。**单场草稿不跨场**：`customTitle` / `noteInput` / `showNote` / `includeFinalPlan` 按 `race.id` 重置，不进入偏好。
- **接线**：`RaceBattleReportModal` 挂载时 `readUiPreference('raceBattleReportPrefs')`、变更时 `writeUiPreference`；手机端同键（见 §16，`showQr` 只读不写）。
- **验证**：`uiPreferences.test.ts` / `uiPreferenceStore.test.ts` / `useRaceBattleReportController.test.tsx` / `RaceBattleReportModal.test.tsx` / `mobile/src/store/uiPreferenceStore.test.ts` 5 文件 47/47；接缝包 57 文件 702/702；`tsconfig.web.json` / `tsconfig.node.json` / `mobile/tsconfig.json` 三端 0 错；按契约 417 未跑全量。

## 16. 手机端战报接入（2026-12-31）

用户截图问「手机端赛马怎么没有战报」——此前只做了桌面，`mobile/src` 没有任何战报 UI。判据：**跨端入口功能设计遗漏补齐**，复用共享战报模型、控制器与偏好中心，不复制业务逻辑。

- **全屏抽屉**：新增 `mobile/src/components/RaceBattleReportSheet.tsx`（`Sheet fullHeight portal dismissable={false}` + `useBackIntercept`，吸顶/吸底毛玻璃、一体化分组开关）；打开时经现有 `loadRaceArtifact` 并发补拉缺失 `finalPlan` 与 `rebuttalA/B/C`（不阻塞首帧预览）。由于 `mobile/package.json` 未引入 `qrcode`，手机端**不展示二维码开关**，且写回偏好时**绝不覆写**桌面已存 `showQr`。
- **导出与分享**：新增 `mobile/src/services/svgExport.ts`（同口径 `createCanvasTextMeasurer` / `svgToPngBlob` / `downloadBlob`，另加 `canShareBlobFile` / `shareBlobFile` 走 Web Share API Level 2 → 系统分享面板）；`mobile/src/services/clipboard.ts` 增 `copyImageBlob`。
- **全局宿主**：新增 `mobile/src/store/raceBattleReportStore.ts`（轻量 zustand，避免膨胀 `remoteStore.ts`，`open(raceId)/close()`）；`mobile/src/App.tsx` 挂 `RaceBattleReportSheetHost`（未缓存的 `raceId` 触发一次 `loadRace`，`BrandHero` 过渡）。
- **四处入口**：对话赛马结果里程碑卡「战报」（`MessageBubble.tsx` `mobile-race-result-battle-report-btn`）、`RaceStatsCard` 标题行「生成战报」（`canExportRaceBattleReport` 门控）、`RacePage` 全流程终态横幅右侧、`MobilePlanOnlyDoneCard` 说明行右侧；后两者挂 `MobileBattleReportThumbnail`（订阅偏好，实时反映版式/主题/语言/币种/隐私），点击直开抽屉。
- **偏好与 i18n**：`mobile/src/store/uiPreferenceStore.ts` 接 `cs.ui.raceBattleReport.v1`（`subscribeMobileRaceBattleReportPrefs` / `getMobileRaceBattleReportPrefsVersion` / 读写）；`mobile/src/i18n/{types,zh,en}.ts` 补 48 条 `raceBattle*` 词条。
- **验证**：定向 7 文件 52/52（`RaceBattleReportSheet.test.tsx` 2/2）；接缝包 `race-cross-end, performance-budgets` 57 文件 706/706；`mobile` Vite 生产构建通过（4685 模块）；`oxlint` 0 警告 0 错误；`mobile/tsconfig.json` 本轮改动文件 0 错；按契约 417 未跑全量。**待用户实测**：手机端统计卡「生成战报」→ 全屏抽屉、横幅缩略预览、分享图片/保存 PNG/复制报告、切场沿用偏好。

## 17. 底栏文案/列宽收口、导出改原生另存与复制零宽变（2026-12-31）

用户实测反馈三处：「缓存率写成『缓23%』看不懂，`总耗时` 排在时长后面别扭」「点保存时系统另存对话框刚打开就弹『已保存』」「点复制按钮宽度会跳一下」。判据：**①③ 属显示与交互口径收口（功能优化）**；**② 属纯实现缺陷**——`<a download>` 同步点击无法感知 Electron 系统另存对话框的完成/取消，必然在弹窗打开瞬间误报成功（已由 `fix` 提交记录，按黄金判据不进功能流水正文，但随之新增的主进程落盘通道属功能能力）。

- **底栏文案与列宽**（`1d9760465`）：
  - `BATTLE_REPORT_STRINGS[lang].cacheCompact` 由 `` `缓${pct}%` `` 改为 `` `缓存率 ${pct}%` ``（`src/shared/raceBattleReport.ts`），竞速转播、典藏奖杯与 Markdown 详报三处同源生效。
  - `renderBroadcastBattleReportSvg` 底栏改为**先画「总耗时」标签、再画时长**（`总耗时 6m 50s`），Token 列起始 `x` 按新顺序重算，避免与时长粘连。
  - `renderRaceBattleReportSvg` 的 4 列 KPI（含二维码）不再等分，改按 `[0.22, 0.31, 0.27, 0.20]` 不等宽槽位给 Token 列留宽，副行 `↑/↓ · 缓存率 NN%` 不再被截断。
  - 回归守卫：`src/shared/raceBattleReportSvg.test.ts` 断言「总耗时」标签坐标先于时长、两种版式均渲染完整「缓存率」且不出现单字缩写。
- **原生另存通道**（`b8b43eee5`）：新增 `IPC.raceBattleReportSave`（`race:battle-report-save`）→ `src/main/ipc/race.ipc.ts` 弹 `dialog.showSaveDialog` 后 `fsp.writeFile`，**写盘完成才返回**；单飞防重入、扩展名白名单（`png` / `md`）、32MB 字节上限、文件名清洗、复用 `DialogDirKey.ExportBattleReport` 记忆上次目录，并登记进 Harness 禁用名单（`src/main/devHarness/isolationPolicy.ts`）。对应 preload 与 `CyberSlotsApi` 声明在 `src/preload/index.ts` / `src/shared/ipc.ts`。
- **落盘后反馈**：`RaceBattleReportModal` 桌面端改走该通道——系统对话框打开期间锁住按钮且**不受后台赛马状态刷新解锁**（`saveDialogOpenRef` 让导出代际号只在对话框关闭后生效），取消静默、写盘成功才弹 `success`、失败弹 `error`；非 Electron 环境回退 `downloadBlob` 且不再误报「已保存」。
- **复制按钮零宽变**：复制按钮由 `inline-flex` 改 `inline-grid`，用两层 `aria-hidden="true" invisible` 占位分别按「默认态」与「已复制态」锁定最宽，spinner 固定 `13×13` 槽位，中英文与图片/Markdown 模式点击前后宽度均不跳动。
- **验证（按契约 417 未跑全量）**：`src/main/ipc/race.battleReportSave.test.ts` 3/3、`raceBattleReportSvg.test.ts` + `raceBattleReport.test.ts` + `isolationPolicy.test.ts` 54 例、`RaceBattleReportModal.test.tsx` 6/6 全绿；13 个改动文件 `oxlint` 0 警告 0 错误；三端 `tsc --noEmit`（`tsconfig.web.json` / `tsconfig.node.json` / `mobile/tsconfig.json`）0 错误；契约 921 已沉淀（`docs/agents/race.md`）。
- **待用户实测**：① 打开有缓存命中的战报，底栏出现 `总耗时 6m 50s` 与 `tokens (缓存率 NN%)`，典藏奖杯的「缓存率」不被截断；② 保存 PNG 与 `.md` 时系统对话框打开期间不弹提示、点取消无提示、选定位置写盘完成后才弹「已保存」；③ 点击复制图片 / 复制 Markdown，变为「已复制」及恢复期间按钮宽度完全不变。
