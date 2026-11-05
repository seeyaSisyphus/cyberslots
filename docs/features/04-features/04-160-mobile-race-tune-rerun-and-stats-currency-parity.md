# 4.160 移动端赛马调整选手与环节重跑 · 错误横幅恢复通道 · 赛马统计卡显示币种双端对齐

> 对应更新：2026-09-12 追加 · 归属模块：大模型赛马 / 移动端 PWA / 远程通道 / 用量统计 · 涉及端：桌面端渲染层 / 移动端 PWA / 主进程远程 RPC · 模块编号：§4.160

---

## 一、背景与用户痛点

随着 CyberSlots 多端协同与大模型赛马工作流（§4.20）的深度演进，用户在手机端（PWA / 手机浏览器）操作赛马以及查看赛后统计时，遇到了两处明显的交互断层与口径失配痛点：

1. **移动端赛马缺少环节重跑与改选手机制，遇到选手停摆或报错后在手机上无法恢复**：
   - 桌面端在裁判环节（选策略页、方案评审页）提供「重跑规划」、「重新出方案」与「调整选手」，在错误横幅中提供「重选策略」、「调整选手」、「重试当前阶段」等完整的干预与自愈入口；
   - 移动端此前完全遗漏了这一链路的远程 RPC 与界面抽屉：当模型遇到调用限流、网络故障或输出不理想导致赛马停摆时，用户在手机上无法调整模型参数，亦无法让裁判重新出方案或重跑规划，只能眼睁睁看着赛马卡死或被迫回到电脑端处理；
   - 早期若直接在顶栏悬挂全局「调整选手」按钮，又会违背「操作入口与环节上下文深度绑定」的心智模型，导致与各环节（未采纳、已采纳未出方案、方案出炉后）的状态判定脱节。
2. **赛马统计卡（`RaceStatsCard`）估算费用漏接 `displayCurrency` 显示币种设置，设置人民币仍显美元**：
   - 用户提请反馈：「我设置里配置费率显示币种是cny，为何赛马统计里还是usd？」；
   - 系统在设置中心已规划并支持了 `settings.displayCurrency`（`'usd' | 'cny'`）与 `settings.cnyRate`（CNY/USD 汇率，默认 7.2），用量统计看板（§4.16）、会话顶栏用量小窗与移动端用量抽屉均已正确支持原币折算；
   - 但桌面端 `RaceStatsCard.tsx` 调用格式化函数 `fmtCost(costUsd)` 时漏传了 `currency` 与 `rate` 参数，退化为默认的 `'usd'`；移动端 `RaceStatsCard.tsx` 更是独立实现了一个写死 `$` 符号的本地格式化函数，完全没有币种感知能力；
   - 根因属于**功能设计遗漏**：费用底层存储与汇总口径始终是 USD（CNY 原价模型按汇率折算），但双端赛马统计卡作为费用估算的呈现点漏接了全局设置。

---

## 二、核心架构与分层落地

### 1. 远程 RPC 通道补齐（`rpcHandler.ts` + `remoteStore.ts`）

为满足移动端赛马全生命周期干预能力，主进程远程通道补齐四个关键赛马控制 RPC，并与桌面编排器（`RaceOrchestrator.ts`）状态窗口保持一致：

- **`race.updateRole`**：
  - 允许在非 `done` 完赛态且角色未被剔除时更新选手的引擎、模型或思考深度（`RoleTuneDraft`）；
  - 仅支持有效参赛角色（`roleA / roleB / roleC / judge`）；
- **`race.restartPlanning`**：
  - 仅限选策略阶段且**尚未采纳任何策略**（`!g.adopt`）时调用；
  - 清空已有各选手的方案与反驳草稿，重置选手状态并拉起新一轮规划流水线；
- **`race.rerunJudge`**：
  - 仅限方案评审阶段（已采纳策略、裁判已出方案草稿，且当前不在裁判输出中）调用；
  - 主进程即时作废旧方案（清空 `finalPlan`、版本号进位），随后以全新裁判会话白纸重跑出方案；
  - 重出期间双端回到「裁判出方案」工作窗（桌面 JudgePanel Working / 手机评审卡整体卸载、裁判角色卡承载执行过程），新方案以 v+1 落盘复位；
- **`race.revokeAdopt`**：
  - 仅限**已采纳策略但裁判尚未出终稿方案**（`g.adopt && !g.hasFinalPlan`）的反悔窗口调用；
  - 撤回采纳标记，赛马回退至选策略步骤；
- **投影即时回写**：
  - 四个 RPC 响应统一回传执行后最新的赛马全量投影 `RemoteRaceGroup`；
  - 移动端 `remoteStore` 对应的 `updateRaceRole / restartRacePlanning / rerunRaceJudge / revokeRaceAdopt` 动作收到回包后，就地覆盖当前 store 中的对应赛马条目，消除二次网络查询与状态延迟。

### 2. 移动端调整选手与裁判抽屉（`RaceTuneSheet.tsx`）

移动端新增 `RaceTuneSheet` 组件（对齐桌面端 `RoleTuneDialog` 的移动同构实现）：

- **逐角色独立配置**：针对参赛选手（`roleA / roleB / roleC`，若开启第三选手）与裁判（`judge`）分卡片列出当前配置；
- **草稿状态与脏检查**：支持在抽屉内切换引擎、模型与思考深度档位（`low / medium / high`），空值物化回填防幻影 dirty，点击保存时仅针对发生真实变更的角色逐个调用 `updateRaceRole`；
- **引擎约束门禁**：对未安装引擎标注 `（未安装）` 并禁用选择；DSH 引擎因服务端绑死不支持赛马角色会话，同样做禁用防护；
- **误触防护契约**：抽屉属于多项表单编辑场景，严格遵循防误触契约声明 `dragToDismiss={false}` 并屏蔽遮罩外部点击关闭，仅能通过「取消」按钮或保存完成关闭，杜绝滑动长列表误关导致丢失草稿；
- **自动恢复联动**：若选手在当前阶段停摆、或裁判处于出方案/修订等待态，保存配置后由主进程编排器自动按新配置重跑，无需额外手动点按。

### 3. 入口上下文收归与桌面同款错误横幅（`RacePage.tsx` + `RaceDecisionCard.tsx`）

坚决废除脱离具体阶段的顶栏全局操作按钮，改选手与重跑入口全部收归环节上下文，与桌面 RaceView / JudgePanel 保持 100% 同构心智：

| 阶段 / 场景 | 移动端入口展示（与桌面端一致） | 交互与防误触 |
|---|---|---|
| **选策略阶段**（`awaitingDecision`） | ↩ 重跑规划 · ⚙ 调整选手 | 「重跑规划」弹出 `ConfirmDialog` 二次确认弹窗，明确提示清空已有方案风险；「调整选手」唤起 `RaceTuneSheet` |
| **方案评审阶段**（`awaitingFinalize`） | ↻ 重新出方案 · ⚙ 调整选手 | 「重新出方案」后旧方案在主进程即时作废（版本进位），评审卡切回裁判出方案工作窗、裁判角色卡回到运行态，新方案以 v+1 落盘复位；「调整选手」唤起抽屉 |
| **裁判出方案等待卡** | 纯等待态（BrandSpinner 脉冲） | 撤除非法放置的重选策略按钮，保持纯净等待体验，与桌面端完全一致 |
| **错误横幅**（`race.error` 且未结案） | 错误正文 · 重选策略 · ⚙ 调整选手 · ↻ 重试当前阶段 · ✕ 隐藏 | 红色通栏警示条：重选策略限已采纳未出方案窗口展示；调整选手打开抽屉保存即自愈；重试当前阶段走 `resume` 流程 |

- **错误横幅生命周期**：
  - 移动端此前完全缺失错误呈现面板，报错后用户在手机端甚至看不到错误原因；
  - 新增错误横幅直接呈现 `race.error` 详细文本；
  - 右侧 ✕ 按钮仅做本地暂时折叠（`errorDismissed`），切换赛马或底层错误正文发生变化时自动复位展开；
  - 用户触发重试或重新恢复后，主进程 `clearInterrupted` 摘掉打断与错误标记，最新投影中 `error` 被清空，横幅自然离场。

### 4. 赛马统计卡费用接入 `displayCurrency` 显示币种设置（`RaceStatsCard.tsx`）

彻底修复用户设置显示币种为 CNY 时赛马统计依然显示 USD 的功能遗漏：

- **桌面端（`src/renderer/src/components/race/RaceStatsCard.tsx`）**：
  - 从 `useChatStore` 响应式读取 `settings.displayCurrency ?? 'usd'` 与 `settings.cnyRate ?? 7.2`；
  - 总计行费用与表格逐阶段明细行的 `fmtCost` 调用全部补齐参数：`fmtCost(costUsd, currency, cnyRate)`；
- **移动端（`mobile/src/components/RaceStatsCard.tsx`）**：
  - 重构本地 `fmtCost` 函数，支持 `currency: 'usd' | 'cny' = 'usd'` 与 `rate = 7.2`；
  - 当 `currency === 'cny'` 时按 `usd * rate` 折算金额、前缀统一使用 `¥`、极小额阈值设为 `<¥0.07`（对应美元 `<$0.01`）；
  - 从 `useRemoteStore` 读取 `settings` 并传参，使总计行与逐阶段费用列均与当前币种严格对齐；
- **口径一致性保障**：
  - 赛马数据底层持久化与统计台账依然统一使用 USD 作为基准货币（CNY 原价模型在入账时已按汇率折算）；
  - 修复纯属展示层正确消费用户配置，与用量看板（§4.16）、会话顶栏用量面板实现 100% 同构对账。

---

## 三、涉及文件与提交清单

| 提交 | 类型 | 涉及文件 | 改动要点 |
|---|---|---|---|
| `fd678d7` | `feat(remote)` | `src/main/remote/rpcHandler.ts`<br>`mobile/src/store/remoteStore.ts` | 远程通道补齐 `race.updateRole`、`race.restartPlanning`、`race.rerunJudge`、`race.revokeAdopt` 四个 RPC 及 store 动作 |
| `d6c67b6` | `feat(mobile)` | `mobile/src/components/RaceTuneSheet.tsx`<br>`mobile/src/components/RaceDecisionCard.tsx`<br>`mobile/src/pages/RacePage.tsx`<br>`mobile/src/i18n/*` | 移动端新增 `RaceTuneSheet` 选手抽屉；决策卡补齐重跑规划与重新出方案；i18n 补齐 14 个中英双语词条 |
| `1b73da3` | `feat(mobile)` | `mobile/src/pages/RacePage.tsx`<br>`mobile/src/components/RaceDecisionCard.tsx`<br>`mobile/src/i18n/*` | 撤掉顶栏全局按钮；改选手与重跑入口统一收归环节上下文；详情页新增桌面同款错误横幅与恢复通道；i18n 补 `raceRetryStage` |
| `ebd9b99` | `fix(race)` | `src/renderer/src/components/race/RaceStatsCard.tsx`<br>`mobile/src/components/RaceStatsCard.tsx` | 双端赛马统计卡全量接入 `displayCurrency` 与 `cnyRate` 参数，修复设置 CNY 后仍显示 USD 的展示遗漏 |

---

## 四、研发规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】与全局用量契约中沉淀以下准则：

1. **赛马环节重跑与改选手入口上下文收归契约（强制）**：
   > 赛马重跑与选手配置调整严禁在顶栏等全局位置悬挂脱节按钮；必须严格收归环节上下文（选策略页「重跑规划/调整选手」、方案评审页「重新出方案/调整选手」、错误横幅「重选策略/调整选手/重试当前阶段」）；选手改动保存后由编排器感知停摆状态自动重跑，与桌面 RaceView/JudgePanel 保持统一心智。
2. **用量与费用估算展示币种全局消费契约（强制）**：
   > 全应用所有费用估算展示卡片与文本（含桌面端与移动端赛马统计卡 `RaceStatsCard`、会话顶栏 `SessionUsageChip`/`SessionUsageSheet`、用量看板等）严禁硬编码 `$` 美元符号或依赖缺省 usd 参数；必须统一消费 `settings.displayCurrency`（'usd' | 'cny'）与 `settings.cnyRate` 汇率折算，保证用户设置 CNY 时全链路展示人民币（`¥`）金额与 `<¥0.07` 极小额阈值。

---

## 五、验证结果

1. **类型检查**：
   - 桌面端：`npm run typecheck`（Node 与 Web 双配置 + `hooks-guard`）全量 0 错误通过；
   - 移动端：`cd mobile && npx tsc --noEmit -p tsconfig.json` 0 错误通过。
2. **自动化单测**：
   - 移动端执行赛马相关单测套件：`RacePage.test.tsx`、`RaceDecisionCard.test.tsx`、`RaceStatsCard.test.tsx`、`remoteStore.raceFire.test.ts`、`RaceStatusPill.test.ts`、`RaceStatusPill.render.test.tsx`、`RaceFireSheet.voice.test.ts` 全部通过（7 个测试套件，32 项测试全部 PASS）。
3. **功能验证**：
   - 在手机端进入赛马，在选策略页可正常打开调整选手抽屉修改引擎/模型，重跑规划触发二次确认弹窗；
   - 模拟赛马报错中断，顶部错误横幅如期浮现，展示错误原因与「重选策略 / 调整选手 / 重试当前阶段」选项；
   - 设置显示币种为 `cny` 后，桌面端与移动端赛马统计卡总额与逐阶段明细行即刻自动以 `¥` 符号和汇率折算后的人民币金额展示，与用量看板口径完全统一。

---

## 六、2026-11-05 追加：赛马角色卡 token 行尾预估费用

### 1. 诉求与判据

用户在手机端赛马页截图反馈：「赛马环节结束选手的 token 数量后面可以加上预估费用」。当时选手卡与执行/审计卡只展示 `↑ 上行 / ↓ 下行` token，费用只在页面底部「赛马统计」卡按**阶段**汇总 —— token 已按角色累计、费用也早已按回合入账，缺的是「角色维度」的展示出口。判据：**展示面补齐**（非缺陷修复）。

### 2. 设计要点

- **只由主进程算价**（契约 376）：`raceProjection.roleView()` 调用 `sessionUsageCost()`，与「本对话累计用量」/ 宿主赛马归并同一出口（usageRowCache + 回退/检查点台账兜底 + 缓存与错峰折扣）；费率表恒不出主进程。
- **只在赛马收场后取数**：`isTerminalStage(g.stage) || g.interrupted`。既贴合「赛马环节结束」语义，也避开生成期热路径 —— 角色流式输出每拍都会改 rev，`usageRowCache` 失配会重算并触发整表防抖落盘；收场后角色会话不再变化，缓存稳定（真实数据 5 场 / 26 个角色会话约 2.35ms/轮）。
- **不谎报免费**：仅投影 `costUsd > 0`；未匹配费率的角色不显示 `¥0`（会被读成「免费」而非「价目未知」）。
- **双符号**：`≈` 表示估算、`≥` 表示含未匹配费率的下限；`fmtCost` 已输出 `<¥0.07` / `<$0.01` 时不再叠前缀，杜绝 `≈<¥0.07`。
- **币种同口径**：金额恒为 USD，端内按 `settings.displayCurrency` / `cnyRate` 折算，与赛马统计卡、用量页一致。

### 3. 改动清单

| 层 | 文件 | 要点 |
|---|---|---|
| 主进程投影 | `src/main/remote/raceProjection.ts` | 角色视图新增 `costUsd` / `costPartial`，仅在收场态取数 |
| 跨端协议 | `src/shared/remote.ts` | `RemoteRaceRoleView` 可选字段；旧桌面缺省 → 不渲染，向后兼容 |
| 手机端 | `mobile/src/pages/RacePage.tsx` | 新增 `RoleCost`；选手卡与执行角色卡 token 行尾渲染；只有台账费用也出行 |
| 测试 | `src/main/remote/raceProjection.test.ts`<br>`mobile/src/pages/RacePage.test.tsx` | 收场/中断/进行中、双符号、仅台账费用、执行角色卡、小额不叠前缀 |

### 4. 验证

- 定向 `npx vitest run src/main/remote/raceProjection.test.ts mobile/src/pages/RacePage.test.tsx` → **2 文件 / 57 例全绿（提交快照复跑）**；
- 改动文件 `tsc`（mobile）与 `oxlint` 干净；`scope:check` 本任务文件零越界；
- 独立子代理两轮只读复核通过（首轮提出的「生成期热路径」「`≈<¥0.07` 双重符号」「测试断言抓不住回归」均已修掉）；
- 按契约 417 **未跑全量**。
- **待用户实测**：结束或中断一场赛马后打开手机端赛马页，选手卡 / 执行角色卡 token 行尾应出现 `≈¥x.xx`；切换显示币种金额随之折算；含未匹配费率模型时显示 `≥` 或不显示，绝不显示 `¥0`。

---

> [← 返回功能列表总指引](../index.md) · [查阅变更日志](../00-changelog.md)
